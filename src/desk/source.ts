import { decodeArchive, MAX_ARCHIVE } from '../bundle/archive.js';
import {
  CATALOG_REVIEW_BUDGET,
  FileRangeSource,
  readCatalog,
  readPrefix,
  resolveCatalogArchivePath,
  type ArchiveCatalog,
} from '../bundle/catalog.js';
import { boundedFile } from './files.js';
import { audit, type LedgerReport } from './ledger.js';
import {
  CatalogReviewSession,
  verificationFromReport,
  type DailyVerification,
} from './catalog-review.js';
import type { MatchView } from '../competition/play.js';
import { MatchError } from '../bundle/wire.js';

export type SourceKind = 'archive' | 'catalog';

export interface MatchLookup {
  matches: MatchView[];
  fingerprint: string;
}

export interface SingleMatchSource {
  kind: SourceKind;
  /** 赛程资料（二进制合档为原始 JSON，目录为已校验的 League）。 */
  league: unknown;
  view: MatchView;
  lookup: MatchLookup;
  /** 目录定点复核时从归档实际读取的字节计数。 */
  archiveBytesRead?: number;
  readCalls?: number;
  byteBudget?: number;
  withinBudget?: boolean;
  catalog?: ArchiveCatalog;
}

export interface ReportSource {
  kind: SourceKind;
  league: unknown;
  report: LedgerReport;
  packets?: Buffer[];
  catalog?: ArchiveCatalog;
  verification?: DailyVerification;
}

/** 区分参数指向的是 PSAR 合档还是 JSON 总档案目录（只读取前 4 字节）。 */
export async function sourceKind(path: string): Promise<SourceKind> {
  const magic = (await readPrefix(path, 4)).toString('ascii');
  return magic === 'PSAR' ? 'archive' : 'catalog';
}

async function openCatalogSession(path: string): Promise<{ catalog: ArchiveCatalog; session: CatalogReviewSession; source: FileRangeSource }> {
  const catalog = await readCatalog(path);
  const archivePath = await resolveCatalogArchivePath(catalog, path);
  const source = await FileRangeSource.open(archivePath);
  return { catalog, session: new CatalogReviewSession(catalog, source), source };
}

/**
 * 取得单场已复核视图。目录路径走定点读取（受 256 KiB 预算约束）；
 * 合档路径保持既有整档复核行为。两条路径产出同一个 play() 视图。
 */
export async function fetchSingleMatch(path: string, fixtureId: string): Promise<SingleMatchSource> {
  if (await sourceKind(path) === 'archive') {
    const source = decodeArchive(await boundedFile(path, MAX_ARCHIVE));
    const report = audit(source.catalogue, source.packets);
    const view = report.matches.find(row => row.fixture === fixtureId);
    if (!view) {
      throw new MatchError('not-found', `match ${fixtureId} has no admitted bundle`);
    }
    return { kind: 'archive', league: source.catalogue, view, lookup: report };
  }
  const { catalog, session, source } = await openCatalogSession(path);
  try {
    const review = await session.requireFixture(fixtureId);
    const bytesRead = source.accounting.bytesRead;
    return {
      kind: 'catalog',
      league: catalog.league,
      view: review.view,
      lookup: { matches: [review.view], fingerprint: catalog.archive.fingerprint ?? catalog.checksum },
      archiveBytesRead: bytesRead,
      readCalls: source.accounting.readCalls,
      byteBudget: CATALOG_REVIEW_BUDGET,
      withinBudget: bytesRead <= CATALOG_REVIEW_BUDGET,
      catalog,
    };
  } finally {
    await source.close();
  }
}

/** 取得整份报表；目录路径按成员定点读取并隔离损坏条目。 */
export async function fetchReportSource(path: string): Promise<ReportSource> {
  if (await sourceKind(path) === 'archive') {
    const source = decodeArchive(await boundedFile(path, MAX_ARCHIVE));
    return {
      kind: 'archive',
      league: source.catalogue,
      report: audit(source.catalogue, source.packets),
      packets: source.packets,
    };
  }
  const { catalog, session, source } = await openCatalogSession(path);
  try {
    const loaded = await session.loadReport();
    return {
      kind: 'catalog',
      league: catalog.league,
      report: loaded.report,
      packets: loaded.packets,
      catalog,
      verification: loaded.verification,
    };
  } finally {
    await source.close();
  }
}

/** 生成“哪些小组仍有未核实赛果”的逐日核验状态。 */
export async function fetchVerification(path: string, group?: string): Promise<DailyVerification> {
  if (await sourceKind(path) === 'archive') {
    const bytes = await boundedFile(path, MAX_ARCHIVE);
    const source = decodeArchive(bytes);
    const report = audit(source.catalogue, source.packets);
    return verificationFromReport(report, path, bytes, group);
  }
  const { session, source } = await openCatalogSession(path);
  try {
    return await session.verifyAll(group);
  } finally {
    await source.close();
  }
}
