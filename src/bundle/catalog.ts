import { timingSafeEqual } from 'node:crypto';
import { open, stat, type FileHandle } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { digest, int, MatchError, Reader } from './wire.js';
import { decodeMatch, MAX_BUNDLE, type DecodedMatch } from './match.js';
import { decodeArchive, MAX_ARCHIVE, MAX_PACKETS, MAX_SCHEDULE } from './archive.js';
import { parseLeague, type League } from '../competition/register.js';
import { boundedFile } from '../desk/files.js';

/**
 * 总档案目录（archive catalog）。
 *
 * 目录是一份独立于合档的小文件：它记录赛程（league）以及合档内每一条
 * 原始比赛字节流的绝对范围（offset/length）与内容摘要（digest）。复核单场
 * 时只按目录做定点读取，不再把整份总档案读入内存。
 */
export const CATALOG_FORMAT = 'pitch-side-archive-catalog';
export const CATALOG_VERSION = 1;
export const CATALOG_MAX_BYTES = 4 * 1024 * 1024;

/** 单场比赛包上限 128 KiB；目录复核一场时从归档实际读取不得超过 256 KiB。 */
export const MAX_MATCH_BYTES = MAX_BUNDLE;
export const CATALOG_REVIEW_BUDGET = 256 * 1024;

export interface CatalogRange {
  offset: number;
  length: number;
  digest: string;
}

export interface CatalogMemberRef extends CatalogRange {
  fixture: string;
}

export interface CatalogEntry {
  fixture: string;
  recorder: string;
  serial: number;
  /** 比赛包字节在合档中的起始绝对偏移（u32 长度前缀之后）。 */
  offset: number;
  /** 比赛包字节数（含其自身 32 字节内容摘要尾）。 */
  length: number;
  /** 4 字节小端长度前缀所在偏移，恒为 offset-4。 */
  prefixOffset: number;
  /** 比赛包内容摘要（decodeMatch 的 fingerprint，即包尾 SHA-256 的 hex）。 */
  digest: string;
  /** 同一比赛在合档中出现的份数（完全相同的重发计为重复）。 */
  appearances: number;
  /** 每一份原始字节流的范围，按合档书写顺序排列。 */
  ranges: CatalogRange[];
}

export interface CatalogBinding {
  /** 建目录时使用的合档路径（可能是相对路径，按目录位置再解析）。 */
  path: string;
  /** 合档文件名，便于把目录与拷贝放在同一目录时重新配对。 */
  name: string;
  /** 建目录时合档的字节数。 */
  bytes: number;
  /** 合档前 12 字节框架头（magic/版本/计数/赛程长度）的 hex。 */
  headerHex: string;
  /** 合档整体摘要（PSAR 尾摘要 hex），完整核验时使用。 */
  fingerprint: string | null;
  /** 建目录时整份合档的 SHA-256。 */
  sha256: string | null;
}

export interface CatalogBody {
  format: string;
  version: number;
  archive: CatalogBinding;
  league: League;
  entries: CatalogEntry[];
  members: CatalogMemberRef[];
}

export interface ArchiveCatalog extends CatalogBody {
  /** 对除 checksum 外的规范化 JSON 计算的 SHA-256，用于发现目录损坏。 */
  checksum: string;
}

export interface ReadAccounting {
  /** 从归档句柄实际读到的字节总数（按 FileHandle.read 返回的 bytesRead 累计）。 */
  bytesRead: number;
  readCalls: number;
  ranges: { offset: number; length: number; bytes: number }[];
}

export interface RangeSource {
  readonly size: number;
  readonly accounting: ReadAccounting;
  readRange(offset: number, length: number): Promise<Buffer>;
  close(): Promise<void>;
}

function emptyAccounting(): ReadAccounting {
  return { bytesRead: 0, readCalls: 0, ranges: [] };
}

/** 递归排序对象键的稳定 JSON，使摘要与键顺序无关。 */
export function canonicalJson(value: unknown): string {
  const stable = (input: unknown): unknown => {
    if (Array.isArray(input)) {
      return input.map(stable);
    }
    if (input !== null && typeof input === 'object') {
      const record = input as Record<string, unknown>;
      return Object.fromEntries(Object.keys(record).sort().map(key => [key, stable(record[key])]));
    }
    return input;
  };
  return JSON.stringify(stable(value));
}

export function catalogChecksum(body: CatalogBody): string {
  return digest(canonicalJson(body)).toString('hex');
}

/** 由目录主体生成带完整性摘要的 JSON 字节。 */
export function encodeCatalog(body: CatalogBody): Buffer {
  const checksum = catalogChecksum(body);
  return Buffer.from(JSON.stringify({ ...body, checksum }, null, 2) + '\n', 'utf8');
}

export function serializeCatalog(catalog: ArchiveCatalog): Buffer {
  return Buffer.from(JSON.stringify(catalog, null, 2) + '\n', 'utf8');
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new MatchError('invalid', `${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function expectHex(value: unknown, lengthBytes: number, label: string): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'string' || !new RegExp(`^[0-9a-f]{${lengthBytes * 2}}$`).test(value)) {
    throw new MatchError('invalid', `${label} must be ${lengthBytes * 2} hex digits`);
  }
  return value;
}

/** 解析并严格校验目录文件；目录损坏或摘要不符一律 fail closed。 */
export function decodeCatalog(bytes: Buffer): ArchiveCatalog {
  if (bytes.length > CATALOG_MAX_BYTES) {
    throw new MatchError('capacity', 'archive catalog exceeds maximum byte count');
  }
  let document: Record<string, unknown>;
  try {
    document = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
  } catch {
    throw new MatchError('invalid', 'archive catalog is not valid JSON');
  }
  const doc = asRecord(document, 'archive catalog');
  if (doc.format !== CATALOG_FORMAT) {
    throw new MatchError('invalid', 'unrecognized archive catalog format');
  }
  if (doc.version !== CATALOG_VERSION) {
    throw new MatchError('invalid', 'unsupported archive catalog version');
  }
  const checksum = expectHex(doc.checksum, 32, 'catalog checksum');
  if (!checksum) {
    throw new MatchError('invalid', 'archive catalog is missing its checksum');
  }
  const body: CatalogBody = {
    format: doc.format as string,
    version: int(doc.version, 'catalog version', 1, CATALOG_VERSION),
    archive: validateBinding(asRecord(doc.archive, 'catalog archive binding')),
    league: parseLeague(doc.league),
    entries: [],
    members: [],
  };
  const rawEntries = Array.isArray(doc.entries) ? doc.entries : [];
  int(rawEntries.length, 'catalog entry count', 0, MAX_PACKETS);
  const fixtures = new Set<string>();
  body.entries = rawEntries.map((value, index) => {
    const row = asRecord(value, `catalog entry ${index + 1}`);
    const fixture = typeof row.fixture === 'string' ? row.fixture : '';
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(fixture)) {
      throw new MatchError('invalid', `catalog entry ${index + 1} has an invalid fixture reference`);
    }
    if (fixtures.has(fixture)) {
      throw new MatchError('invalid', `catalog lists fixture ${fixture} more than once`);
    }
    fixtures.add(fixture);
    const offset = int(row.offset, 'catalog member offset', 0, MAX_ARCHIVE);
    const length = int(row.length, 'catalog member length', 1, MAX_BUNDLE);
    const prefixOffset = int(row.prefixOffset, 'catalog prefix offset', 0, MAX_ARCHIVE);
    if (prefixOffset !== offset - 4) {
      throw new MatchError('invalid', `catalog entry ${fixture} has an inconsistent length prefix offset`);
    }
    if (offset + length > body.archive.bytes) {
      throw new MatchError('invalid', `catalog entry ${fixture} range lies outside its bound archive`);
    }
    const entryDigest = expectHex(row.digest, 32, `catalog entry ${fixture} digest`);
    if (!entryDigest) {
      throw new MatchError('invalid', `catalog entry ${fixture} is missing its digest`);
    }
    const rawRanges = Array.isArray(row.ranges) ? row.ranges : [];
    const ranges: CatalogRange[] = rawRanges.map((rangeValue, rangeIndex) => {
      const range = asRecord(rangeValue, `catalog range ${fixture}:${rangeIndex + 1}`);
      const rangeOffset = int(range.offset, 'catalog range offset', 0, MAX_ARCHIVE);
      const rangeLength = int(range.length, 'catalog range length', 1, MAX_BUNDLE);
      if (rangeOffset + rangeLength > body.archive.bytes) {
        throw new MatchError('invalid', `catalog range ${fixture}:${rangeIndex + 1} lies outside its bound archive`);
      }
      const rangeDigest = expectHex(range.digest, 32, `catalog range ${fixture} digest`);
      if (!rangeDigest) {
        throw new MatchError('invalid', `catalog range ${fixture}:${rangeIndex + 1} is missing its digest`);
      }
      return { offset: rangeOffset, length: rangeLength, digest: rangeDigest };
    });
    if (!ranges.some(range => range.offset === offset && range.length === length && range.digest === entryDigest)) {
      throw new MatchError('invalid', `catalog entry ${fixture} primary range is not among its recorded ranges`);
    }
    return {
      fixture,
      recorder: typeof row.recorder === 'string' ? row.recorder : '',
      serial: int(row.serial, 'catalog device serial', 1, 0xffffffff),
      offset, length, prefixOffset, digest: entryDigest,
      appearances: int(row.appearances ?? ranges.length, 'catalog appearances', 1, MAX_PACKETS),
      ranges,
    };
  });
  const rawMembers = Array.isArray(doc.members) ? doc.members : [];
  int(rawMembers.length, 'catalog member count', 0, MAX_PACKETS * 2);
  body.members = rawMembers.map((value, index) => {
    const row = asRecord(value, `catalog member ${index + 1}`);
    const fixture = typeof row.fixture === 'string' ? row.fixture : '';
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(fixture)) {
      throw new MatchError('invalid', `catalog member ${index + 1} has an invalid fixture reference`);
    }
    const offset = int(row.offset, 'catalog member offset', 0, MAX_ARCHIVE);
    const length = int(row.length, 'catalog member length', 1, MAX_BUNDLE);
    if (offset + length > body.archive.bytes) {
      throw new MatchError('invalid', `catalog member ${fixture} lies outside its bound archive`);
    }
    const memberDigest = expectHex(row.digest, 32, `catalog member ${fixture} digest`);
    if (!memberDigest) {
      throw new MatchError('invalid', `catalog member ${fixture} is missing its digest`);
    }
    return { fixture, offset, length, digest: memberDigest };
  });
  const expected = catalogChecksum(body);
  if (!timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(checksum, 'hex'))) {
    throw new MatchError('invalid', 'archive catalog checksum mismatch');
  }
  return { ...body, checksum };
}

function validateBinding(value: Record<string, unknown>): CatalogBinding {
  const path = typeof value.path === 'string' && value.path.trim() ? value.path : '';
  if (!path) {
    throw new MatchError('invalid', 'catalog archive binding is missing its path');
  }
  const name = typeof value.name === 'string' && value.name ? value.name : basename(path);
  const bytes = int(value.bytes, 'catalog archive byte count', 1, MAX_ARCHIVE);
  const headerHex = expectHex(value.headerHex, 12, 'catalog archive header');
  if (!headerHex) {
    throw new MatchError('invalid', 'catalog archive binding is missing its header');
  }
  const fingerprint = expectHex(value.fingerprint, 32, 'catalog archive fingerprint');
  const sha256 = expectHex(value.sha256, 32, 'catalog archive digest');
  return { path, name, bytes, headerHex, fingerprint, sha256 };
}

interface ArchiveWalk {
  schedule: Buffer;
  members: { prefixOffset: number; offset: number; length: number; bytes: Buffer }[];
}

/** 只走框架，不校验尾摘要（校验由 decodeArchive 完成），用于取得每条目的绝对偏移。 */
export function walkArchive(bytes: Buffer): ArchiveWalk {
  const reader = new Reader(bytes);
  if (reader.take(4).toString('ascii') !== 'PSAR') {
    throw new MatchError('invalid', 'unrecognized evidence archive', 0);
  }
  if (reader.u8() !== 1 || reader.u8() !== 0) {
    throw new MatchError('invalid', 'unsupported evidence archive flags', 4);
  }
  const count = int(reader.u16(), 'packet count', 0, MAX_PACKETS);
  const scheduleLength = int(reader.u32(), 'schedule bytes', 1, MAX_SCHEDULE);
  const schedule = reader.take(scheduleLength);
  const members: ArchiveWalk['members'] = [];
  for (let index = 0; index < count; index += 1) {
    const prefixOffset = reader.offset;
    const length = int(reader.u32(), 'match packet byte count', 1, MAX_BUNDLE);
    const offset = reader.offset;
    const packet = reader.take(length);
    members.push({ prefixOffset, offset, length, bytes: packet });
  }
  return { schedule, members };
}

/** 从一份已编码的总档案构建目录（建目录时允许整读档案，不受单场 256 KiB 限制）。 */
export function buildCatalogDocument(archiveBytes: Buffer, archivePath: string): ArchiveCatalog {
  if (archiveBytes.length > MAX_ARCHIVE) {
    throw new MatchError('capacity', 'evidence archive exceeds maximum byte count');
  }
  const decoded = decodeArchive(archiveBytes);
  const league = parseLeague(decoded.catalogue);
  const walk = walkArchive(archiveBytes);
  if (walk.members.length !== (decoded.packets as Buffer[]).length) {
    throw new MatchError('invalid', 'archive framing does not match its decoded member count');
  }
  const entries = new Map<string, CatalogEntry>();
  const members: CatalogMemberRef[] = [];
  walk.members.forEach((member, index) => {
    const packet = decoded.packets[index] ?? member.bytes;
    const source: DecodedMatch = decodeMatch(packet);
    const range: CatalogRange = { offset: member.offset, length: member.length, digest: source.fingerprint };
    members.push({ fixture: source.match, ...range });
    const existing = entries.get(source.match);
    if (existing) {
      existing.appearances += 1;
      existing.ranges.push(range);
    } else {
      entries.set(source.match, {
        fixture: source.match,
        recorder: source.recorder,
        serial: source.serial,
        offset: member.offset,
        length: member.length,
        prefixOffset: member.prefixOffset,
        digest: source.fingerprint,
        appearances: 1,
        ranges: [range],
      });
    }
  });
  const body: CatalogBody = {
    format: CATALOG_FORMAT,
    version: CATALOG_VERSION,
    archive: {
      path: archivePath,
      name: basename(archivePath),
      bytes: archiveBytes.length,
      headerHex: archiveBytes.subarray(0, 12).toString('hex'),
      fingerprint: decoded.fingerprint,
      sha256: digest(archiveBytes).toString('hex'),
    },
    league,
    entries: [...entries.values()].sort((a, b) => a.fixture.localeCompare(b.fixture)),
    members,
  };
  return { ...body, checksum: catalogChecksum(body) };
}

export async function readCatalog(path: string): Promise<ArchiveCatalog> {
  return decodeCatalog(await boundedFile(path, CATALOG_MAX_BYTES));
}

/** 语义别名：从合档字节构建目录文档。 */
export const createCatalog = buildCatalogDocument;
/** 语义别名：解析并校验目录字节。 */
export const parseCatalog = decodeCatalog;

/**
 * 解析目录所绑定的合档路径。目录与合档拷贝放在同一目录（同名）时优先使用
 * 该拷贝，从而支持“拿着目录复核当天拷贝”的工作方式。
 */
export async function resolveCatalogArchivePath(catalog: ArchiveCatalog, catalogPath: string): Promise<string> {
  const directory = dirname(catalogPath);
  const binding = catalog.archive;
  // 1) 目录旁的同名合档拷贝：对应“拷贝当天总档案后拿着目录复核”的工作方式。
  // 2) 建目录时记录的路径（绝对路径原样使用；相对路径相对当前工作目录）。
  // 3) 相对记录路径相对目录解析；最后再按文件名在目录与工作目录中寻找。
  const candidates: string[] = [
    join(directory, binding.name),
    ...(isAbsolute(binding.path) ? [binding.path] : [resolve(process.cwd(), binding.path)]),
    resolve(directory, binding.path),
    join(process.cwd(), binding.name),
  ];
  for (const candidate of candidates) {
    try {
      const info = await stat(candidate);
      if (info.isFile()) {
        return candidate;
      }
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  return candidates[0] as string;
}

export async function readPrefix(path: string, length: number): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY);
  try {
    const buffer = Buffer.alloc(length);
    const response = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, response.bytesRead);
  } finally {
    await handle.close();
  }
}

/** 基于文件句柄的定点读取源，逐次累计实际读到的归档字节。 */
export class FileRangeSource implements RangeSource {
  readonly accounting: ReadAccounting = emptyAccounting();

  private constructor(private readonly handle: FileHandle, readonly fileSize: number) {}

  get size(): number {
    return this.fileSize;
  }

  static async open(path: string): Promise<FileRangeSource> {
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        await handle.close();
        throw new MatchError('io', 'archive path does not identify a regular file');
      }
      return new FileRangeSource(handle, info.size);
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error;
    }
  }

  async readRange(offset: number, length: number): Promise<Buffer> {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length <= 0) {
      throw new MatchError('invalid', 'catalog range has invalid bounds', offset);
    }
    if (offset + length > this.fileSize) {
      throw new MatchError('conflict', 'catalog range extends past the end of the archive', offset);
    }
    const buffer = Buffer.allocUnsafe(length);
    let position = 0;
    while (position < length) {
      const response = await this.handle.read(buffer, position, length - position, offset + position);
      if (response.bytesRead === 0) {
        throw new MatchError('conflict', 'archive member bytes are incomplete', offset + position);
      }
      position += response.bytesRead;
      this.accounting.bytesRead += response.bytesRead;
      this.accounting.readCalls += 1;
    }
    this.accounting.ranges.push({ offset, length, bytes: length });
    return buffer;
  }

  async close(): Promise<void> {
    await this.handle.close();
  }
}

/** 内存缓冲读取源，供单元测试以同一套计数逻辑核验读取预算。 */
export class BufferRangeSource implements RangeSource {
  readonly accounting: ReadAccounting = emptyAccounting();

  constructor(private readonly bytes: Buffer) {}

  get size(): number {
    return this.bytes.length;
  }

  async readRange(offset: number, length: number): Promise<Buffer> {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length <= 0) {
      throw new MatchError('invalid', 'catalog range has invalid bounds', offset);
    }
    if (offset + length > this.bytes.length) {
      throw new MatchError('conflict', 'catalog range extends past the end of the archive', offset);
    }
    this.accounting.bytesRead += length;
    this.accounting.readCalls += 1;
    this.accounting.ranges.push({ offset, length, bytes: length });
    return this.bytes.subarray(offset, offset + length);
  }

  async close(): Promise<void> {}
}
