import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { encodeMatch, type MatchBundle } from '../src/bundle/match.js';
import { encodeArchive } from '../src/bundle/archive.js';
import {
  BufferRangeSource,
  buildCatalogDocument,
  CATALOG_REVIEW_BUDGET,
  decodeCatalog,
  encodeCatalog,
  FileRangeSource,
  serializeCatalog,
  type CatalogBody,
} from '../src/bundle/catalog.js';
import { CatalogReviewSession } from '../src/desk/catalog-review.js';
import { fetchReportSource, fetchSingleMatch, fetchVerification } from '../src/desk/source.js';
import { audit, matchTimeline } from '../src/desk/ledger.js';
import { scoreAt } from '../src/desk/technical.js';
import { qualification } from '../src/desk/qualification.js';
import type { League } from '../src/competition/register.js';

function school(id: string, group: string, caption: string) {
  return { id, group, name: caption, sheet: [1, 2, 3, 4, 5, 6].map(jersey => ({
    id: `${id}-${jersey}`, jersey, name: `队员 ${jersey}`, eligible: jersey !== 6,
  })) };
}

function fixture(id: string, home: string, away: string, recorder: string) {
  return { id, home, away, recorder, half: 300, maximum: 750, substitutions: 2, selections: [[1, 2, 3], [1, 2, 3]] as [number[], number[]] };
}

function twoGroupLeague(): League {
  return {
    title: '双组目录核验合成赛',
    teams: [school('red', 'a', '红队'), school('blue', 'a', '蓝队'), school('green', 'a', '绿队'),
      school('north', 'b', '北队'), school('south', 'b', '南队')] as League['teams'],
    fixtures: [
      fixture('a-rb', 'red', 'blue', 'field-a1'),
      fixture('a-rg', 'red', 'green', 'field-a1'),
      fixture('a-bg', 'blue', 'green', 'field-a2'),
      fixture('b-ns', 'north', 'south', 'field-b1'),
    ],
  };
}

function rbBundle(): MatchBundle {
  return { match: 'a-rb', recorder: 'field-a1', serial: 1, actions: [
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
}

/** 约 117 KiB 的完整比赛包：早期进球 + 大量 500 字节备注。 */
function bigBundle(): MatchBundle {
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

function bgBundle(): MatchBundle {
  return { match: 'a-bg', recorder: 'field-a2', serial: 1, actions: [
    { sequence: 1, second: 0, kind: 'start' },
    { sequence: 2, second: 40, kind: 'goal', side: 'away', actor: 3, own: false },
    { sequence: 3, second: 300, kind: 'half' },
    { sequence: 4, second: 300, kind: 'resume' },
    { sequence: 5, second: 600, kind: 'finish' },
  ] };
}

function bnsBundle(): MatchBundle {
  return { match: 'b-ns', recorder: 'field-b1', serial: 1, actions: [
    { sequence: 1, second: 0, kind: 'start' },
    { sequence: 2, second: 40, kind: 'goal', side: 'away', actor: 3, own: false },
    { sequence: 3, second: 300, kind: 'half' },
    { sequence: 4, second: 300, kind: 'resume' },
    { sequence: 5, second: 600, kind: 'finish' },
  ] };
}

interface Day {
  folder: string;
  league: League;
  packets: Buffer[];
  archive: Buffer;
  catalog: ReturnType<typeof buildCatalogDocument>;
  archivePath: string;
  catalogPath: string;
}

async function buildDay(t: TestContext): Promise<Day> {
  const folder = await mkdtemp(join(tmpdir(), 'pitch-catalog-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const league = twoGroupLeague();
  const bundles = [rbBundle(), bigBundle(), bgBundle(), bnsBundle()];
  const packets = bundles.map(encodeMatch);
  const archive = encodeArchive(league, packets);
  const archivePath = join(folder, 'day.psar');
  const catalogPath = join(folder, 'day.catalog.json');
  await writeFile(archivePath, archive);
  const catalog = buildCatalogDocument(archive, archivePath);
  await writeFile(catalogPath, serializeCatalog(catalog));
  return { folder, league, packets, archive, catalog, archivePath, catalogPath };
}

function cli(args: string[], status = 0): any {
  const run = spawnSync(process.execPath, ['dist/src/main.js', ...args], { encoding: 'utf8', timeout: 15000 });
  if (run.error) {
    throw run.error;
  }
  assert.equal(run.status, status, run.stdout + '\n' + run.stderr);
  return JSON.parse(status === 1 ? run.stderr : run.stdout);
}

test('catalog round trip carries ranges, digests and an integrity checksum', () => {
  const league = twoGroupLeague();
  const packets = [encodeMatch(rbBundle()), encodeMatch(bnsBundle())];
  const archive = encodeArchive(league, packets);
  const catalog = buildCatalogDocument(archive, '/tmp/day.psar');
  const decoded = decodeCatalog(serializeCatalog(catalog));
  assert.equal(decoded.format, 'pitch-side-archive-catalog');
  assert.equal(decoded.entries.length, 2);
  assert.deepEqual(decoded.league.fixtures.map(f => f.id), ['a-bg', 'a-rb', 'a-rg', 'b-ns']);
  assert.deepEqual(decoded.entries.map(e => e.fixture), ['a-rb', 'b-ns']);
  const rb = decoded.entries.find(e => e.fixture === 'a-rb')!;
  assert.equal(rb.length, packets[0]!.length);
  assert.equal(rb.prefixOffset, rb.offset - 4);
  assert.equal(rb.digest, createHash('sha256').update(packets[0]!.subarray(0, -32)).digest('hex'));
  assert.throws(() => decodeCatalog(serializeCatalog(catalog).subarray(0, -20)), /JSON|checksum/);
  const tampered = Buffer.from(serializeCatalog(catalog));
  tampered[120] ^= 1;
  assert.throws(() => decodeCatalog(tampered), /catalog checksum mismatch|not valid JSON/);
});

test('catalog review of a <=128KiB complete match reads at most 256KiB from the archive', async t => {
  const day = await buildDay(t);
  const bigEntry = day.catalog.entries.find(e => e.fixture === 'a-rg')!;
  assert.ok(bigEntry.length <= 128 * 1024);
  assert.ok(day.archive.length > 256 * 1024 || bigEntry.length > 100 * 1024);

  // 内存计数源：同一会话内重复查询命中缓存，不产生第二次归档读取。
  const memorySource = new BufferRangeSource(day.archive);
  const session = new CatalogReviewSession(day.catalog, memorySource);
  const first = await session.requireFixture('a-rg');
  assert.deepEqual(first.view.score, [1, 0]);
  assert.equal(first.view.events[1]!.awarded, 'red');
  const firstBytes = memorySource.accounting.bytesRead;
  assert.ok(firstBytes <= CATALOG_REVIEW_BUDGET, `read ${firstBytes} bytes exceeds budget`);
  assert.equal(firstBytes, bigEntry.length + 4);
  const second = await session.requireFixture('a-rg');
  assert.equal(second.view, first.view);
  assert.equal(memorySource.accounting.bytesRead, firstBytes, 'repeated query must be served from cache');

  // 真实文件句柄计数路径（CLI 使用的路径）。
  const fileSource = await FileRangeSource.open(day.archivePath);
  try {
    const fileSession = new CatalogReviewSession(day.catalog, fileSource);
    const review = await fileSession.requireFixture('a-rg');
    assert.deepEqual(review.view.score, [1, 0]);
    assert.ok(fileSource.accounting.bytesRead <= CATALOG_REVIEW_BUDGET);
    assert.equal(fileSource.accounting.readCalls, 2); // 4 字节长度前缀 + 整包
  } finally {
    await fileSource.close();
  }

  // fetchSingleMatch 的 CLI 同构入口返回预算判定。
  const single = await fetchSingleMatch(day.catalogPath, 'a-rg');
  assert.equal(single.kind, 'catalog');
  assert.equal(single.archiveBytesRead, bigEntry.length + 4);
  assert.equal(single.withinBudget, true);
});

test('truncated tail of another group is isolated: target answers, groups report unverified', async t => {
  const day = await buildDay(t);
  const bns = day.catalog.entries.find(e => e.fixture === 'b-ns')!;
  const cut = bns.offset + Math.floor(bns.length / 2);
  const damagedPath = join(day.folder, 'copied-day.psar');
  await writeFile(damagedPath, day.archive.subarray(0, cut));

  const source = await FileRangeSource.open(damagedPath);
  const session = new CatalogReviewSession(day.catalog, source);
  try {
    const status = await session.verifyAll();
    assert.deepEqual(status.unverifiedGroups, ['b']);
    assert.deepEqual(status.completeGroups, ['a']);
    const groupB = status.groups.find(g => g.group === 'b')!;
    assert.equal(groupB.complete, false);
    assert.equal(groupB.unverified[0]!.fixture, 'b-ns');
    assert.equal(groupB.unverified[0]!.code, 'unreadable');
    const groupA = status.groups.find(g => g.group === 'a')!;
    assert.deepEqual(groupA.verifiedFinal.sort(), ['a-bg', 'a-rb', 'a-rg']);
    assert.equal(status.archiveBinding?.sizeMatch, false);
    assert.equal(status.archiveBinding?.actualBytes, cut);

    // 本组目标场首尾完整，仍可在预算内调出第 2 条动作与比分。
    const target = await session.requireFixture('a-rg');
    assert.equal(target.view.events[1]!.action.kind, 'goal');
    assert.deepEqual(target.view.score, [1, 0]);
    assert.ok(source.accounting.bytesRead <= CATALOG_REVIEW_BUDGET + 1000);
    await assert.rejects(session.requireFixture('b-ns'), /extends past the end|incomplete/);
  } finally {
    await source.close();
  }

  // 目录与被就地截断的同名合档放在一起时，fetchVerification 走同一隔离结论。
  const inPlace = join(day.folder, 'inplace');
  const catalogHere = join(inPlace, 'day.catalog.json');
  await rm(inPlace, { recursive: true, force: true });
  await mkdir(inPlace, { recursive: true });
  await writeFile(join(inPlace, 'day.psar'), day.archive.subarray(0, cut));
  await writeFile(catalogHere, serializeCatalog(day.catalog));
  const daily = await fetchVerification(catalogHere);
  assert.deepEqual(daily.unverifiedGroups, ['b']);
  assert.deepEqual(daily.completeGroups, ['a']);
});

test('mispointed or checksum-tampered catalog entries cannot certify results', async t => {
  const day = await buildDay(t);
  // 结构合法、摘要重新计算，但 a-rg 的指针被错指到 b-ns。
  const body = structuredClone(day.catalog) as unknown as CatalogBody & { checksum?: string };
  delete body.checksum;
  const rg = body.entries.find(e => e.fixture === 'a-rg')!;
  const bns = body.entries.find(e => e.fixture === 'b-ns')!;
  rg.offset = bns.offset;
  rg.prefixOffset = bns.prefixOffset;
  rg.length = bns.length;
  rg.digest = bns.digest;
  rg.ranges = [{ offset: bns.ranges[0]!.offset, length: bns.ranges[0]!.length, digest: bns.ranges[0]!.digest }];
  const wrongCatalog = decodeCatalog(encodeCatalog(body));
  const source = new BufferRangeSource(day.archive);
  const session = new CatalogReviewSession(wrongCatalog, source);
  await assert.rejects(session.requireFixture('a-rg'), /points to another match b-ns/);

  // 目录文件字节损坏直接拒绝。
  const badPath = join(day.folder, 'bad.catalog.json');
  const bad = Buffer.from(serializeCatalog(day.catalog));
  bad[200] ^= 0xff;
  await writeFile(badPath, bad);
  assert.equal(cli(['timeline', badPath, 'a-rg', '1', '1'], 1).reason, 'invalid');

  // 目录指向另一份合档（偏移处不是声明的比赛包）同样 fail closed。
  const otherLeague = twoGroupLeague();
  const otherArchive = encodeArchive(otherLeague, [encodeMatch(bgBundle()), encodeMatch(rbBundle())]);
  const otherCatalog = buildCatalogDocument(otherArchive, join(day.folder, 'other.psar'));
  const otherSource = new BufferRangeSource(otherArchive);
  const otherSession = new CatalogReviewSession(day.catalog, otherSource);
  await assert.rejects(otherSession.requireFixture('a-rg'), /digest|points to another|length prefix|truncated|extends past|incomplete|checksum/);
  void otherCatalog;
});

test('old catalog keeps serving unchanged entries of a later completed archive and can be refreshed', async t => {
  const day = await buildDay(t);
  // 旧档只有先写入的两场；后来补齐的合档把新比赛追加在末尾，旧范围不变。
  const v1Packets = [encodeMatch(rbBundle()), encodeMatch(bnsBundle())];
  const v1Archive = encodeArchive(day.league, v1Packets);
  const v1Catalog = buildCatalogDocument(v1Archive, join(day.folder, 'v1.psar'));
  const v2Packets = [encodeMatch(rbBundle()), encodeMatch(bnsBundle()), encodeMatch(bigBundle()), encodeMatch(bgBundle())];
  const v2Archive = encodeArchive(day.league, v2Packets);
  await writeFile(join(day.folder, 'v2.psar'), v2Archive);
  const oldSession = new CatalogReviewSession(v1Catalog, new BufferRangeSource(v2Archive));
  const rbView = await oldSession.requireFixture('a-rb');
  const full = audit(day.league, day.packets);
  const rbFull = full.matches.find(m => m.fixture === 'a-rb')!;
  assert.deepEqual(rbView.view, rbFull);
  const oldStatus = await oldSession.verifyAll();
  assert.deepEqual(oldStatus.matches.filter(m => m.status === 'verified-final').map(m => m.fixture).sort(), ['a-rb', 'b-ns']);
  assert.ok(oldStatus.matches.filter(m => m.status === 'unverified').every(m => m.reason?.includes('no directory entry')));

  // 用后来补齐的档案重新生成目录后，四场全部核实。
  const refreshed = buildCatalogDocument(v2Archive, join(day.folder, 'v2.psar'));
  const freshSession = new CatalogReviewSession(refreshed, new BufferRangeSource(v2Archive));
  const status = await freshSession.verifyAll();
  assert.deepEqual(status.unverifiedGroups, []);
  assert.equal(status.matches.length, 4);
});

test('catalog partial replay and full review agree on scores and action attribution', async t => {
  const day = await buildDay(t);
  const fullReport = audit(day.league, day.packets);
  const session = new CatalogReviewSession(day.catalog, new BufferRangeSource(day.archive));
  for (const fixture of day.league.fixtures) {
    const review = await session.requireFixture(fixture.id);
    const fullView = fullReport.matches.find(m => m.fixture === fixture.id)!;
    assert.deepEqual(review.view, fullView, `single-match view for ${fixture.id} must equal full audit`);
    const clip = matchTimeline({ matches: [review.view] }, fixture.id, 3, 8);
    const fullClip = matchTimeline(fullReport, fixture.id, 3, 8);
    assert.deepEqual(clip, fullClip, `timeline clip for ${fixture.id}`);
    const at = scoreAt({ matches: [review.view] }, fixture.id, 400);
    const fullAt = scoreAt(fullReport, fixture.id, 400);
    assert.deepEqual(at, fullAt, `score-at for ${fixture.id}`);
  }
  // 第 7 条动作（creek 式换人后进球归属）在两条路径上一致。
  const rbCatalog = await session.requireFixture('a-rb');
  const seventh = rbCatalog.view.events[6]!;
  assert.equal(seventh.action.kind, 'goal');
  assert.equal(seventh.awarded, 'red');
  assert.deepEqual(seventh.score, [2, 0]);
});

test('qualification uses only the group own verified evidence and CLI catalog flow works', async t => {
  const day = await buildDay(t);
  // 完整目录：a 组 red 两胜 6 分第一；b 组 north/south 战平？b-ns 中 away(south) 进球，
  // 即 south 1-0 胜 north：south 3 分。
  const source = await fetchReportSource(day.catalogPath);
  const qA = qualification(source.report, 'a', 1);
  assert.equal(qA.complete, true);
  assert.deepEqual(qA.definite, ['red']);
  const qB = qualification(source.report, 'b', 1);
  assert.equal(qB.complete, true);
  assert.deepEqual(qB.definite, ['south']);

  // CLI：archive 自动附带目录；显式 catalog / timeline / action / verify / qualify 全通。
  const cliFolder = await mkdtemp(join(tmpdir(), 'pitch-catalog-cli-'));
  t.after(() => rm(cliFolder, { recursive: true, force: true }));
  const schedulePath = join(cliFolder, 'league.json');
  await writeFile(schedulePath, JSON.stringify(day.league));
  const bundlePaths = [rbBundle(), bigBundle(), bgBundle(), bnsBundle()].map((bundle, i) =>
    join(cliFolder, `m${i}.pslg`));
  for (const [i, bundle] of [rbBundle(), bigBundle(), bgBundle(), bnsBundle()].entries()) {
    await writeFile(bundlePaths[i]!, encodeMatch(bundle));
  }
  const archivePath = join(cliFolder, 'day.psar');
  const built = cli(['archive', schedulePath, archivePath, ...bundlePaths]);
  assert.equal(built.fixtures, 4);
  assert.ok(built.catalog.endsWith('day.psar.catalog.json'));
  await readFile(join(cliFolder, 'day.psar.catalog.json'));
  const catalogPath = join(cliFolder, 'day.catalog.json');
  const cat = cli(['catalog', archivePath, catalogPath]);
  assert.equal(cat.entries, 4);

  const timeline = cli(['timeline', catalogPath, 'a-rg', '1', '2']);
  assert.deepEqual(timeline.entryScore, [0, 0]);
  assert.deepEqual(timeline.exitScore, [1, 0]);
  assert.equal(timeline.readAccounting.withinBudget, true);
  assert.ok(timeline.readAccounting.bytes <= CATALOG_REVIEW_BUDGET);
  const action = cli(['action', catalogPath, 'a-rb', '8']);
  assert.equal(action.action.kind, 'goal');
  assert.equal(action.attribution.awarded, 'blue'); // 第 8 条是 home actor3 乌龙，计入 away(blue)
  assert.deepEqual(action.score, [2, 1]);
  const verify = cli(['verify', catalogPath]);
  assert.deepEqual(verify.unverifiedGroups, []);
  assert.deepEqual(verify.completeGroups.sort(), ['a', 'b']);
  const qualifyA = cli(['qualify', catalogPath, 'a', '1']);
  assert.deepEqual(qualifyA.definite, ['red']);
  const inventory = cli(['inventory', catalogPath]);
  assert.equal(inventory.packets.length, 4);
  assert.equal(inventory.catalog, cat.checksum);

  // 损坏目录经 CLI 拒绝。
  const brokenCatalog = join(cliFolder, 'broken.json');
  const broken = Buffer.from(await readFile(catalogPath));
  broken[300] ^= 1;
  await writeFile(brokenCatalog, broken);
  assert.equal(cli(['score-at', brokenCatalog, 'a-rb', '100'], 1).reason, 'invalid');
});
