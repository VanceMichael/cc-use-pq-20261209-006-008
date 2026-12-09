import { decodeMatch, type DecodedMatch } from '../bundle/match.js';
import { MatchError, type Failure } from '../bundle/wire.js';
import {
  type ArchiveCatalog,
  type CatalogEntry,
  type RangeSource,
  type ReadAccounting,
} from '../bundle/catalog.js';
import { admission, fixtureFor, type League } from '../competition/register.js';
import { play, type MatchView } from '../competition/play.js';
import { audit, type LedgerReport } from './ledger.js';

export type VerifyCode = 'unreadable' | 'checksum' | 'mispointed' | 'rules' | 'not-found' | 'invalid';
export type VerifyStatus = 'verified-final' | 'verified-open' | 'unverified';

export type Inspection =
  | { ok: true; bytes: Buffer; decoded: DecodedMatch; view: MatchView }
  | { ok: false; code: VerifyCode; reason: string };

export interface FixtureVerification {
  fixture: string;
  group: string;
  status: VerifyStatus;
  phase?: string;
  score?: [number, number];
  reason?: string;
  code?: VerifyCode;
  /** 核验该场时从归档实际读取的字节增量。 */
  archiveBytesRead: number;
}

export interface GroupVerification {
  group: string;
  total: number;
  verifiedFinal: string[];
  verifiedOpen: string[];
  unverified: { fixture: string; code: VerifyCode; reason: string }[];
  /** 组内每一场都有完整且校验通过的完赛证据。 */
  complete: boolean;
}

export interface BindingDiagnostic {
  recordedBytes: number;
  actualBytes: number;
  sizeMatch: boolean;
  headerMatch: boolean;
  archivePath: string;
}

export interface DailyVerification {
  kind: 'catalog' | 'archive';
  source: string;
  catalogChecksum?: string;
  archiveBinding: BindingDiagnostic | null;
  accounting: ReadAccounting;
  groups: GroupVerification[];
  unverifiedGroups: string[];
  completeGroups: string[];
  matches: FixtureVerification[];
}

export interface FixtureReview {
  entry: CatalogEntry;
  view: MatchView;
  decoded: DecodedMatch;
  bytes: Buffer;
  accounting: ReadAccounting;
}

export function codeToFailure(code: VerifyCode): Failure {
  switch (code) {
    case 'not-found':
      return 'not-found';
    case 'rules':
      return 'rules';
    case 'unreadable':
      return 'conflict';
    case 'mispointed':
      return 'conflict';
    case 'checksum':
    case 'invalid':
    default:
      return 'invalid';
  }
}

function inspectionFromError(error: unknown): Inspection {
  if (error instanceof MatchError) {
    const code: VerifyCode = error.reason === 'not-found' ? 'not-found'
      : error.reason === 'rules' ? 'rules'
      : error.reason === 'conflict' ? 'mispointed'
      : 'invalid';
    return { ok: false, code, reason: error.message };
  }
  return { ok: false, code: 'invalid', reason: error instanceof Error ? error.message : String(error) };
}

function decodeMatchOrNull(bytes: Buffer): DecodedMatch | null {
  try {
    return decodeMatch(bytes);
  } catch {
    return null;
  }
}

/** 对一段比赛包字节执行与全量复核完全相同的解码、准入和赛程推演。 */
export function inspectPacketBytes(league: League, bytes: Buffer, expectedFixture?: string): Inspection {
  try {
    const decoded = decodeMatch(bytes);
    if (expectedFixture !== undefined && decoded.match !== expectedFixture) {
      return { ok: false, code: 'mispointed',
        reason: `catalog entry for ${expectedFixture} points to match ${decoded.match}` };
    }
    const fixture = fixtureFor(league, decoded.match);
    admission(league, decoded);
    const view = play(league, fixture, decoded);
    return { ok: true, bytes, decoded, view };
  } catch (error) {
    return inspectionFromError(error);
  }
}

/**
 * 目录驱动的定点复核会话。
 *
 * 所有归档读取都经过 RangeSource 计数；同一会话内重复查同一场直接返回缓存的
 * 推演结果，不再触碰归档。任何目录/范围/摘要/身份/规则问题都收敛为
 * Inspection 失败，由调用方决定拒绝单场查询或在日报中标记未核实。
 */
export class CatalogReviewSession {
  private readonly inspections = new Map<string, Inspection>();

  constructor(readonly catalog: ArchiveCatalog, readonly source: RangeSource) {}

  async probeBinding(): Promise<BindingDiagnostic> {
    let headerMatch = false;
    try {
      const header = await this.source.readRange(0, 12);
      headerMatch = header.toString('hex') === this.catalog.archive.headerHex;
    } catch {
      headerMatch = false;
    }
    return {
      recordedBytes: this.catalog.archive.bytes,
      actualBytes: this.source.size,
      sizeMatch: this.source.size === this.catalog.archive.bytes,
      headerMatch,
      archivePath: this.catalog.archive.path,
    };
  }

  private async inspectEntry(entry: CatalogEntry): Promise<Inspection> {
    const cached = this.inspections.get(entry.fixture);
    if (cached) {
      return cached;
    }
    let inspection: Inspection;
    try {
      const prefix = await this.source.readRange(entry.prefixOffset, 4);
      const declaredLength = prefix.readUInt32LE(0);
      if (declaredLength !== entry.length) {
        inspection = { ok: false, code: 'mispointed',
          reason: `length prefix at ${entry.prefixOffset} declares ${declaredLength} bytes but catalog records ${entry.length}` };
      } else {
        const bytes = await this.source.readRange(entry.offset, entry.length);
        const decoded = decodeMatchOrNull(bytes);
        if (decoded === null) {
          inspection = { ok: false, code: 'invalid', reason: 'match packet failed its framing or content checksum' };
        } else if (decoded.fingerprint !== entry.digest) {
          inspection = { ok: false, code: 'checksum',
            reason: `member digest ${decoded.fingerprint} does not match catalog entry ${entry.digest}` };
        } else if (decoded.match !== entry.fixture) {
          inspection = { ok: false, code: 'mispointed',
            reason: `catalog entry ${entry.fixture} points to another match ${decoded.match}` };
        } else {
          inspection = inspectPacketBytes(this.catalog.league, bytes, entry.fixture);
        }
      }
    } catch (error) {
      if (error instanceof MatchError && (error.reason === 'conflict' || error.reason === 'io')) {
        inspection = { ok: false, code: 'unreadable', reason: error.message };
      } else {
        inspection = inspectionFromError(error);
      }
    }
    this.inspections.set(entry.fixture, inspection);
    return inspection;
  }

  /** 单场复核：资料不完整或目录不可信时抛 MatchError，绝不返回推断结果。 */
  async requireFixture(fixtureId: string): Promise<FixtureReview> {
    const entry = this.catalog.entries.find(row => row.fixture === fixtureId);
    if (!entry) {
      throw new MatchError('not-found', `catalog does not list match ${fixtureId}`);
    }
    const inspection = await this.inspectEntry(entry);
    if (!inspection.ok) {
      throw new MatchError(codeToFailure(inspection.code), inspection.reason);
    }
    return {
      entry,
      view: inspection.view,
      decoded: inspection.decoded,
      bytes: inspection.bytes,
      accounting: {
        bytesRead: this.source.accounting.bytesRead,
        readCalls: this.source.accounting.readCalls,
        ranges: [...this.source.accounting.ranges],
      },
    };
  }

  /** 逐场核验整个赛程（可限定小组），产出哪些小组仍有未核实赛果。 */
  async verifyAll(groupFilter?: string): Promise<DailyVerification> {
    const binding = await this.probeBinding();
    const groupOf = new Map(this.catalog.league.teams.map(team => [team.id, team.group]));
    const fixtures = [...this.catalog.league.fixtures].sort((a, b) => a.id.localeCompare(b.id));
    const matches: FixtureVerification[] = [];
    for (const fixture of fixtures) {
      const group = groupOf.get(fixture.home) ?? 'unknown';
      if (groupFilter !== undefined && group !== groupFilter) {
        continue;
      }
      const entry = this.catalog.entries.find(row => row.fixture === fixture.id);
      const before = this.source.accounting.bytesRead;
      if (!entry) {
        matches.push({ fixture: fixture.id, group, status: 'unverified', code: 'not-found',
          reason: 'catalog has no directory entry for this scheduled match', archiveBytesRead: 0 });
        continue;
      }
      const inspection = await this.inspectEntry(entry);
      const bytesRead = this.source.accounting.bytesRead - before;
      if (inspection.ok) {
        matches.push({
          fixture: fixture.id, group,
          status: inspection.view.phase === 'finished' ? 'verified-final' : 'verified-open',
          phase: inspection.view.phase, score: [...inspection.view.score] as [number, number],
          archiveBytesRead: bytesRead,
        });
      } else {
        matches.push({ fixture: fixture.id, group, status: 'unverified', code: inspection.code,
          reason: inspection.reason, archiveBytesRead: bytesRead });
      }
    }
    const groups = this.summarizeGroups(matches, groupFilter);
    return {
      kind: 'catalog',
      source: this.catalog.archive.path,
      catalogChecksum: this.catalog.checksum,
      archiveBinding: binding,
      accounting: {
        bytesRead: this.source.accounting.bytesRead,
        readCalls: this.source.accounting.readCalls,
        ranges: [...this.source.accounting.ranges],
      },
      groups,
      unverifiedGroups: groups.filter(group => !group.complete).map(group => group.group),
      completeGroups: groups.filter(group => group.complete).map(group => group.group),
      matches,
    };
  }

  private summarizeGroups(matches: FixtureVerification[], groupFilter?: string): GroupVerification[] {
    const groupIds = [...new Set(this.catalog.league.teams.map(team => team.group))]
      .filter(group => groupFilter === undefined || group === groupFilter)
      .sort((a, b) => a.localeCompare(b));
    return groupIds.map(group => {
      const rows = matches.filter(row => row.group === group);
      const verifiedFinal = rows.filter(row => row.status === 'verified-final').map(row => row.fixture);
      const verifiedOpen = rows.filter(row => row.status === 'verified-open').map(row => row.fixture);
      const unverified = rows.filter(row => row.status === 'unverified')
        .map(row => ({ fixture: row.fixture, code: row.code ?? 'invalid', reason: row.reason ?? 'unverified' }));
      const scheduled = this.catalog.league.fixtures.filter(fixture =>
        (this.catalog.league.teams.find(team => team.id === fixture.home)?.group ?? null) === group).length;
      return {
        group,
        total: scheduled,
        verifiedFinal: verifiedFinal.sort(),
        verifiedOpen: verifiedOpen.sort(),
        unverified: unverified.sort((a, b) => a.fixture.localeCompare(b.fixture)),
        complete: scheduled > 0 && unverified.length === 0 && verifiedFinal.length === scheduled,
      };
    });
  }

  /**
   * 用目录定点读出全部可解码成员并走同一套 audit，得到与整档复核同构的报表。
   * 读不出或摘要/解码失败的成员被隔离为未核实，不参与积分，也不会拖垮整组查询。
   */
  async loadReport(): Promise<{ report: LedgerReport; verification: DailyVerification; packets: Buffer[]; skipped: string[] }> {
    const packets: Buffer[] = [];
    const skipped: string[] = [];
    for (const member of this.catalog.members) {
      try {
        const bytes = await this.source.readRange(member.offset, member.length);
        const decoded = decodeMatch(bytes);
        if (decoded.fingerprint !== member.digest || decoded.match !== member.fixture) {
          skipped.push(member.fixture);
          continue;
        }
        packets.push(bytes);
      } catch {
        skipped.push(member.fixture);
      }
    }
    const report = audit(this.catalog.league, packets);
    const verification = await this.verifyAll();
    return { report, verification, packets, skipped };
  }
}

/** 整份二进制归档的核验结果（无目录时的全量路径，所有成员已由外层摘要保护）。 */
export function verificationFromReport(report: LedgerReport, sourcePath: string, bytes: Buffer, groupFilter?: string): DailyVerification {
  const allMatches: FixtureVerification[] = report.matches.map(view => ({
    fixture: view.fixture,
    group: groupOfCoverage(report, view.fixture),
    status: view.phase === 'finished' ? 'verified-final' : 'verified-open',
    phase: view.phase,
    score: [...view.score] as [number, number],
    archiveBytesRead: bytes.length,
  }));
  const known = new Set(allMatches.map(row => row.fixture));
  for (const coverage of report.coverage) {
    if (groupFilter !== undefined && coverage.group !== groupFilter) {
      continue;
    }
    for (const fixture of coverage.pending) {
      if (!known.has(fixture)) {
        allMatches.push({ fixture, group: coverage.group, status: 'unverified', code: 'not-found',
          reason: 'archive has no admitted bundle for this scheduled match', archiveBytesRead: 0 });
      }
    }
    for (const fixture of coverage.ongoing) {
      if (!known.has(fixture)) {
        allMatches.push({ fixture, group: coverage.group, status: 'unverified', code: 'invalid',
          reason: 'match evidence is not finished', archiveBytesRead: 0 });
      }
    }
  }
  const matches = groupFilter === undefined
    ? allMatches
    : allMatches.filter(row => row.group === groupFilter);
  const groupIds = report.coverage.map(row => row.group)
    .filter(group => groupFilter === undefined || group === groupFilter)
    .sort();
  const groups: GroupVerification[] = groupIds.map(group => {
    const rows = matches.filter(row => row.group === group);
    const coverage = report.coverage.find(row => row.group === group)!;
    return {
      group,
      total: coverage.total,
      verifiedFinal: rows.filter(row => row.status === 'verified-final').map(row => row.fixture).sort(),
      verifiedOpen: rows.filter(row => row.status === 'verified-open').map(row => row.fixture).sort(),
      unverified: rows.filter(row => row.status === 'unverified')
        .map(row => ({ fixture: row.fixture, code: row.code ?? 'invalid', reason: row.reason ?? 'unverified' }))
        .sort((a, b) => a.fixture.localeCompare(b.fixture)),
      complete: coverage.allFinal,
    };
  });
  return {
    kind: 'archive',
    source: sourcePath,
    archiveBinding: { recordedBytes: bytes.length, actualBytes: bytes.length, sizeMatch: true, headerMatch: true, archivePath: sourcePath },
    accounting: { bytesRead: bytes.length, readCalls: 1, ranges: [{ offset: 0, length: bytes.length, bytes: bytes.length }] },
    groups,
    unverifiedGroups: groups.filter(group => !group.complete).map(group => group.group),
    completeGroups: groups.filter(group => group.complete).map(group => group.group),
    matches: matches.sort((a, b) => a.fixture.localeCompare(b.fixture)),
  };
}

function groupOfCoverage(report: LedgerReport, fixture: string): string {
  const coverage = report.coverage.find(cov =>
    cov.final.includes(fixture) || cov.ongoing.includes(fixture) || cov.pending.includes(fixture));
  return coverage?.group ?? 'unknown';
}
