/**
 * 目录定点复核演示（合成数据，离线运行）。
 *
 * 场景：当天总档案含两个小组；摄影组只复核 a 组一场约 117 KiB 的完整比赛，
 * 纪律组关心 b 组。拷贝档案时 b 组最后一场的靠后字节被截断，而总档案目录
 * 正确。程序演示：
 *  1. 用目录定点读出目标场，实际归档读取 ≤ 256 KiB；
 *  2. 调出指定动作与当时比分、动作归属；
 *  3. verify 明确列出仍有未核实赛果的小组；
 *  4. 未核实小组不能确认晋级，完整组不受其他组影响；
 *  5. 目录局部回看与整档复核的比分/归属完全一致；
 *  6. 旧目录对后来补齐的档案中未变动条目仍然可用，重生成目录后全覆盖。
 * 运行：npm run build && npm run catalog-demo
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeMatch, type MatchBundle } from '../src/bundle/match.js';
import { encodeArchive } from '../src/bundle/archive.js';
import {
  BufferRangeSource,
  buildCatalogDocument,
  CATALOG_REVIEW_BUDGET,
  FileRangeSource,
  serializeCatalog,
} from '../src/bundle/catalog.js';
import { CatalogReviewSession } from '../src/desk/catalog-review.js';
import { audit, matchTimeline } from '../src/desk/ledger.js';
import type { League } from '../src/competition/register.js';

function school(id: string, group: string, caption: string) {
  return { id, group, name: caption, sheet: [1, 2, 3, 4, 5, 6].map(jersey => ({
    id: `${id}-${jersey}`, jersey, name: `合成队员 ${jersey}`, eligible: jersey !== 6,
  })) };
}
function schedule(id: string, home: string, away: string, recorder: string) {
  return { id, home, away, recorder, half: 300, maximum: 750, substitutions: 2, selections: [[1, 2, 3], [1, 2, 3]] as [number[], number[]] };
}

const league: League = {
  title: '目录复核双组合成日',
  teams: [school('red', 'a', '红队'), school('blue', 'a', '蓝队'), school('green', 'a', '绿队'),
    school('north', 'b', '北队'), school('south', 'b', '南队')] as League['teams'],
  fixtures: [
    schedule('a-rb', 'red', 'blue', 'field-a1'),
    schedule('a-rg', 'red', 'green', 'field-a1'),
    schedule('a-bg', 'blue', 'green', 'field-a2'),
    schedule('b-ns', 'north', 'south', 'field-b1'),
  ],
};

const rb: MatchBundle = { match: 'a-rb', recorder: 'field-a1', serial: 1, actions: [
  { sequence: 1, second: 0, kind: 'start' },
  { sequence: 2, second: 34, kind: 'goal', side: 'home', actor: 1, own: false },
  { sequence: 3, second: 155, kind: 'card', side: 'away', actor: 2, card: 'yellow' },
  { sequence: 4, second: 300, kind: 'half' },
  { sequence: 5, second: 300, kind: 'substitute', side: 'home', out: 1, into: 4 },
  { sequence: 6, second: 300, kind: 'resume' },
  { sequence: 7, second: 354, kind: 'goal', side: 'home', actor: 4, own: false },
  { sequence: 8, second: 481, kind: 'goal', side: 'home', actor: 3, own: true },
  { sequence: 9, second: 562, kind: 'card', side: 'away', actor: 2, card: 'yellow' },
  { sequence: 10, second: 610, kind: 'finish' },
] };

function bigMatch(): MatchBundle {
  const K = 230;
  const actions: MatchBundle['actions'] = [
    { sequence: 1, second: 0, kind: 'start' },
    { sequence: 2, second: 10, kind: 'goal', side: 'home', actor: 1, own: false },
  ];
  for (let j = 0; j < K; j += 1) {
    actions.push({ sequence: 3 + j, second: 20 + Math.floor((j * 270) / K), kind: 'remark', text: 'x'.repeat(500) });
  }
  actions.push(
    { sequence: 3 + K, second: 300, kind: 'half' },
    { sequence: 4 + K, second: 300, kind: 'substitute', side: 'home', out: 1, into: 4 },
    { sequence: 5 + K, second: 300, kind: 'resume' },
    { sequence: 6 + K, second: 610, kind: 'finish' },
  );
  return { match: 'a-rg', recorder: 'field-a1', serial: 2, actions };
}

const bg: MatchBundle = { match: 'a-bg', recorder: 'field-a2', serial: 1, actions: [
  { sequence: 1, second: 0, kind: 'start' },
  { sequence: 2, second: 40, kind: 'goal', side: 'away', actor: 3, own: false },
  { sequence: 3, second: 300, kind: 'half' },
  { sequence: 4, second: 300, kind: 'resume' },
  { sequence: 5, second: 600, kind: 'finish' },
] };
const bns: MatchBundle = { match: 'b-ns', recorder: 'field-b1', serial: 1, actions: [
  { sequence: 1, second: 0, kind: 'start' },
  { sequence: 2, second: 40, kind: 'goal', side: 'away', actor: 3, own: false },
  { sequence: 3, second: 300, kind: 'half' },
  { sequence: 4, second: 300, kind: 'resume' },
  { sequence: 5, second: 600, kind: 'finish' },
] };

function cli(args: string[]): any {
  const run = spawnSync(process.execPath, [join(process.cwd(), 'dist/src/main.js'), ...args], { encoding: 'utf8', timeout: 15000 });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return JSON.parse(run.stdout);
}

const folder = await mkdtemp(join(tmpdir(), 'pitch-catalog-day-'));
try {
  const packets = [encodeMatch(rb), encodeMatch(bigMatch()), encodeMatch(bg), encodeMatch(bns)];
  const archive = encodeArchive(league, packets);
  const archivePath = join(folder, 'day.psar');
  const catalogPath = join(folder, 'day.catalog.json');
  await writeFile(archivePath, archive);
  const catalog = buildCatalogDocument(archive, archivePath);
  const catalogText = serializeCatalog(catalog);
  await writeFile(catalogPath, catalogText);

  // 拷贝当天总档案：目录与同名合档放在 copied/ 目录；b 组最后一场靠后字节被截断。
  const copyDir = join(folder, 'copied');
  await mkdir(copyDir, { recursive: true });
  const bnsEntry = catalog.entries.find(e => e.fixture === 'b-ns')!;
  const cut = bnsEntry.offset + Math.floor(bnsEntry.length / 2);
  await writeFile(join(copyDir, 'day.psar'), archive.subarray(0, cut));
  const copiedCatalogPath = join(copyDir, 'day.catalog.json');
  await writeFile(copiedCatalogPath, catalogText);

  // 摄影组复核 a 组大场：对损坏拷贝做定点读取，计数实际归档字节。
  const damagedSource = await FileRangeSource.open(join(copyDir, 'day.psar'));
  const damagedSession = new CatalogReviewSession(catalog, damagedSource);
  let target;
  let damagedStatus;
  try {
    target = await damagedSession.requireFixture('a-rg');
    damagedStatus = await damagedSession.verifyAll();
  } finally {
    await damagedSource.close();
  }
  const readBytes = target.accounting.bytesRead;
  assert.ok(target.entry.length <= 128 * 1024, 'target packet must be within 128 KiB');
  assert.ok(readBytes <= CATALOG_REVIEW_BUDGET, `archive reads ${readBytes} > 256 KiB`);
  assert.deepEqual(target.view.score, [1, 0]);
  assert.deepEqual(damagedStatus.unverifiedGroups, ['b']);
  assert.deepEqual(damagedStatus.completeGroups, ['a']);

  // CLI 对“目录 + 同名损坏拷贝”的核验与单场查询（目录解析优先同目录同名档案）。
  const cliVerify = cli(['verify', copiedCatalogPath]);
  assert.deepEqual(cliVerify.unverifiedGroups, ['b']);
  assert.deepEqual(cliVerify.completeGroups, ['a']);
  const cliAction = cli(['action', copiedCatalogPath, 'a-rg', '2']);
  assert.equal(cliAction.action.kind, 'goal');
  assert.deepEqual(cliAction.score, [1, 0]);
  assert.equal(cliAction.attribution.awarded, 'red');
  assert.ok(cliAction.readAccounting.bytes <= CATALOG_REVIEW_BUDGET);
  const cliQualifyB = cli(['qualify', copiedCatalogPath, 'b', '1']);
  assert.equal(cliQualifyB.complete, false);
  assert.deepEqual(cliQualifyB.definite, []);
  assert.deepEqual(cliQualifyB.unverified, ['b-ns']);
  const cliQualifyA = cli(['qualify', copiedCatalogPath, 'a', '1']);
  assert.equal(cliQualifyA.complete, true);
  assert.deepEqual(cliQualifyA.definite, ['red']);

  // 完整复核（原始总档案）与目录局部回看的比分、动作归属一致。
  const fullReport = audit(league, packets);
  const goodSource = await FileRangeSource.open(archivePath);
  try {
    const goodSession = new CatalogReviewSession(catalog, goodSource);
    for (const fixture of league.fixtures) {
      const review = await goodSession.requireFixture(fixture.id);
      const fullView = fullReport.matches.find(m => m.fixture === fixture.id)!;
      assert.deepEqual(review.view, fullView);
      const clip = (report: typeof fullReport, id: string) =>
        matchTimeline(report, id, 1, 12).events.map(e => [e.action.sequence, e.score, e.awarded ?? null]);
      assert.deepEqual(clip({ matches: [review.view] } as typeof fullReport, fixture.id), clip(fullReport, fixture.id));
    }
  } finally {
    await goodSource.close();
  }

  // 旧目录 + 后来补齐的档案：旧条目字节与偏移未变，仍可复核；重生成目录后全覆盖。
  const v1Archive = encodeArchive(league, [encodeMatch(rb), encodeMatch(bns)]);
  const v1Catalog = buildCatalogDocument(v1Archive, join(folder, 'v1.psar'));
  const v2Archive = encodeArchive(league, [encodeMatch(rb), encodeMatch(bns), encodeMatch(bigMatch()), encodeMatch(bg)]);
  const oldOnNew = new CatalogReviewSession(v1Catalog, new BufferRangeSource(v2Archive));
  const oldRb = await oldOnNew.requireFixture('a-rb');
  assert.deepEqual(oldRb.view, fullReport.matches.find(m => m.fixture === 'a-rb'));
  const refreshed = buildCatalogDocument(v2Archive, join(folder, 'v2.psar'));
  const freshStatus = await new CatalogReviewSession(refreshed, new BufferRangeSource(v2Archive)).verifyAll();
  assert.deepEqual(freshStatus.unverifiedGroups, []);

  console.log(JSON.stringify({
    target: { fixture: 'a-rg', actionSequence: 2, score: cliAction.score, awarded: cliAction.attribution.awarded,
      packetBytes: target.entry.length, archiveBytesRead: readBytes, budgetBytes: CATALOG_REVIEW_BUDGET,
      withinBudget: readBytes <= CATALOG_REVIEW_BUDGET },
    damagedCopy: { truncatedAt: cut, unverifiedGroups: damagedStatus.unverifiedGroups,
      completeGroups: damagedStatus.completeGroups,
      unverifiedMatches: damagedStatus.groups.flatMap(g => g.unverified.map(u => `${g.group}:${u.fixture}(${u.code})`)) },
    qualificationOnDamagedCopy: { a: { complete: cliQualifyA.complete, definite: cliQualifyA.definite },
      b: { complete: cliQualifyB.complete, definite: cliQualifyB.definite, unverified: cliQualifyB.unverified } },
    consistency: 'catalog single-match views and timeline clips deep-equal full audit',
    staleCatalog: 'old entries still verify on the appended archive; refreshed catalog covers all 4 matches',
  }, null, 2));
} finally {
  await rm(folder, { recursive: true, force: true });
}
