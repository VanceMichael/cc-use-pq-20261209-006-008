import { decodeArchive, encodeArchive, MAX_ARCHIVE, MAX_PACKETS, MAX_SCHEDULE, readJson } from './bundle/archive.js';
import { compileBundle } from './bundle/import.js';
import { decodeMatch, MAX_BUNDLE, MAX_EVENTS, MAX_SECOND } from './bundle/match.js';
import { int, key, MatchError } from './bundle/wire.js';
import { buildCatalogDocument, readCatalog, serializeCatalog } from './bundle/catalog.js';
import { parseLeague } from './competition/register.js';
import { boundedFile, saveResult } from './desk/files.js';
import { audit, compareGroups, matchTimeline } from './desk/ledger.js';
import { catalogManifest, checkReport, groupEvidence, manifest } from './desk/provenance.js';
import { benchEvidence, discipline, leadWindows, teamReview } from './desk/summary.js';
import { qualification } from './desk/qualification.js';
import { scoreAt, technical } from './desk/technical.js';
import { fetchReportSource, fetchSingleMatch, fetchVerification, sourceKind } from './desk/source.js';

const commands = [
  'pack MATCH-JSON BUNDLE',
  'inspect BUNDLE',
  'archive SCHEDULE ARCHIVE [BUNDLE...]',
  'inventory ARCHIVE',
  'review ARCHIVE REPORT',
  'check ARCHIVE REPORT',
  'group ARCHIVE GROUP',
  'timeline ARCHIVE MATCH FIRST LAST',
  'score-at ARCHIVE MATCH SECOND',
  'players ARCHIVE MATCH',
  'compare BEFORE-ARCHIVE AFTER-ARCHIVE',
  'discipline ARCHIVE [GROUP]',
  'team ARCHIVE TEAM',
  'bench ARCHIVE TEAM',
  'lead ARCHIVE MATCH',
  'qualify ARCHIVE GROUP SLOTS',
  'catalog ARCHIVE CATALOG',
  'action ARCHIVE_OR_CATALOG MATCH SEQUENCE',
  'verify ARCHIVE_OR_CATALOG [GROUP]',
  'coverage ARCHIVE_OR_CATALOG [GROUP]',
];

function print(response: unknown): void {
  console.log(JSON.stringify(response,null,2));
}

function sized(value: string, max: number): number {
  if (!/^\d+$/.test(value)) {
    throw new MatchError('invalid','numeric arguments need decimal digits');
  }
  return int(Number(value),'numeric argument',0,max);
}

async function collect(paths:string[]):Promise<Buffer[]> {
  int(paths.length,'directory input files',0,MAX_PACKETS);
  let remaining = MAX_ARCHIVE;
  const files: Buffer[] = [];
  for (const path of paths) {
    const packet=await boundedFile(path,Math.min(remaining,MAX_BUNDLE));
    remaining-=packet.length + 4;
    if (remaining<0) {
      throw new MatchError('capacity','match inputs exceed archive capacity');
    }
    files.push(packet);
  }
  return files;
}

function readAccounting(single: Awaited<ReturnType<typeof fetchSingleMatch>>) {
  if (single.kind !== 'catalog') {
    return undefined;
  }
  return { bytes:single.archiveBytesRead, readCalls:single.readCalls,
    budgetBytes:single.byteBudget, withinBudget:single.withinBudget };
}

async function prepare(command:string,args:string[]):Promise<boolean> {
  if (command==='pack' && args.length===2) {
    const raw=readJson(await boundedFile(args[0],MAX_SCHEDULE),'editable bundle');
    const bytes=compileBundle(raw);
    await saveResult(args[1],bytes);
    print({ path:args[1],bytes:bytes.length });
    return true;
  }
  if (command==='inspect' && args.length===1) {
    print(decodeMatch(await boundedFile(args[0],MAX_BUNDLE)));
    return true;
  }
  if (command==='archive' && args.length>=2) {
    const document=parseLeague(readJson(await boundedFile(args[0],MAX_SCHEDULE),'schedule'));
    const packets=await collect(args.slice(2));
    const report=audit(document,packets);
    const output=encodeArchive(document,packets);
    await saveResult(args[1],output);
    // 归档生成时同步产出同名目录（<archive>.catalog.json），也可用 catalog 命令另存。
    const catalog=buildCatalogDocument(output,args[1]);
    const catalogPath=`${args[1]}.catalog.json`;
    await saveResult(catalogPath,serializeCatalog(catalog));
    print({ path:args[1],bytes:output.length,fixtures:report.matches.length,
      catalog:catalogPath,catalogEntries:catalog.entries.length });
    return true;
  }
  if ((command==='catalog' || command==='catalogue' || command==='index' || command==='directory') && args.length===2) {
    const archiveBytes=await boundedFile(args[0],MAX_ARCHIVE);
    const catalog=buildCatalogDocument(archiveBytes,args[0]);
    const encoded=serializeCatalog(catalog);
    await saveResult(args[1],encoded);
    print({ path:args[1],archive:args[0],entries:catalog.entries.length,
      members:catalog.members.length,bytes:encoded.length,checksum:catalog.checksum });
    return true;
  }
  return false;
}

async function review(command:string,args:string[]):Promise<boolean> {
  if (command==='inventory' && args.length===1) {
    if (await sourceKind(args[0])==='catalog') {
      const catalog=await readCatalog(args[0]);
      print(catalogManifest(catalog));
      return true;
    }
    const archive=decodeArchive(await boundedFile(args[0],MAX_ARCHIVE));
    print({ archive:archive.fingerprint,...manifest(archive.catalogue,archive.packets) });
    return true;
  }
  if (command==='review' && args.length===2) {
    const source=await fetchReportSource(args[0]);
    const report=source.report;
    await saveResult(args[1],JSON.stringify(report,null,2)+'\n');
    print({ path:args[1],fingerprint:report.fingerprint,fixtures:report.matches.length,
      source:source.kind,unverified:source.verification?.unverifiedGroups ?? [] });
    return true;
  }
  if (command==='check' && args.length===2) {
    const source=await fetchReportSource(args[0]);
    const report=readJson(await boundedFile(args[1],MAX_ARCHIVE*4),'saved report');
    const verified=checkReport(report,source.league,source.packets ?? []);
    print(verified);
    if (!verified.matches) {
      process.exitCode=2;
    }
    return true;
  }
  return false;
}

async function query(command:string,args:string[]):Promise<boolean> {
  if (command==='group' && args.length===2) {
    const source=await fetchReportSource(args[0]);
    const evidence=groupEvidence(source.report,args[1]);
    const row=source.verification?.groups.find(group=>group.group===args[1]);
    print(row ? { ...evidence, verification:row } : evidence);
    return true;
  }
  if (command==='timeline' && args.length===4) {
    const matchId=key(args[1],'match');
    const first=int(sized(args[2],MAX_EVENTS),'first event',1,MAX_EVENTS);
    const last=int(sized(args[3],MAX_EVENTS),'last event',first,MAX_EVENTS);
    const single=await fetchSingleMatch(args[0],matchId);
    const timeline=matchTimeline(single.lookup,matchId,first,last);
    const accounting=readAccounting(single);
    print(accounting ? { ...timeline, readAccounting:accounting } : timeline);
    return true;
  }
  if (command==='score-at' && args.length===3) {
    const matchId=key(args[1],'match');
    const single=await fetchSingleMatch(args[0],matchId);
    const result=scoreAt(single.lookup,single.view.fixture,sized(args[2],MAX_SECOND));
    const accounting=readAccounting(single);
    print(accounting ? { ...result, readAccounting:accounting } : result);
    return true;
  }
  if (command==='action' && args.length===3) {
    const matchId=key(args[1],'match');
    const sequence=int(sized(args[2],MAX_EVENTS),'action sequence',1,MAX_EVENTS);
    const single=await fetchSingleMatch(args[0],matchId);
    const event=single.view.events[sequence-1];
    if (!event) {
      throw new MatchError('not-found',`match ${matchId} has no action ${sequence}`);
    }
    const accounting=readAccounting(single);
    print({ fixture:single.view.fixture,source:single.view.fingerprint,sequence,
      second:event.action.second,phase:event.phase,action:event.action,
      score:event.score,
      attribution:{ team:event.team ?? null,player:event.player ?? null,
        awarded:event.awarded ?? null,outgoing:event.outgoing ?? null,incoming:event.incoming ?? null },
      ...(accounting ? { readAccounting:accounting } : {}) });
    return true;
  }
  if (command==='players' && args.length===2) {
    const matchId=key(args[1],'match');
    const single=await fetchSingleMatch(args[0],matchId);
    print(technical(single.league,single.view));
    return true;
  }
  if (command==='discipline' && (args.length===1 || args.length===2)) {
    const source=await fetchReportSource(args[0]);
    print(discipline(source.report,args[1]));
    return true;
  }
  if (command==='bench' && args.length===2) {
    const source=await fetchReportSource(args[0]);
    print(benchEvidence(source.report,args[1]));
    return true;
  }
  if (command==='team' && args.length===2) {
    const source=await fetchReportSource(args[0]);
    print(teamReview(source.report,source.league,args[1]));
    return true;
  }
  if (command==='lead' && args.length===2) {
    const matchId=key(args[1],'fixture');
    const single=await fetchSingleMatch(args[0],matchId);
    print(leadWindows(single.lookup,single.league,matchId));
    return true;
  }
  if (command==='qualify' && args.length===3) {
    const group=key(args[1],'group');
    const source=await fetchReportSource(args[0]);
    const slots=sized(args[2],64);
    const result=qualification(source.report,group,slots);
    const row=source.verification?.groups.find(item=>item.group===group);
    if (source.kind==='catalog' && row) {
      print({ ...result, unverified:row.unverified.map(item=>item.fixture), verification:row });
    } else {
      print(result);
    }
    return true;
  }
  if (command==='compare' && args.length===2) {
    const old=(await fetchReportSource(args[0])).report;
    const update=(await fetchReportSource(args[1])).report;
    print(compareGroups(old,update));
    return true;
  }
  if ((command==='verify' || command==='status' || command==='coverage') && (args.length===1 || args.length===2)) {
    const group=args[1]===undefined ? undefined : key(args[1],'group');
    const verification=await fetchVerification(args[0],group);
    if (group!==undefined && !verification.groups.some(row=>row.group===group)) {
      throw new MatchError('not-found',`group ${group} does not occur in the league`);
    }
    print(verification);
    return true;
  }
  return false;
}

async function main([command,...args]:string[]):Promise<void> {
  if (!command || command==='--help') {
    print({ usage:'npm start -- COMMAND',commands });
    return;
  }
  if (await prepare(command,args) || await review(command,args) || await query(command,args)) {
    return;
  }
  throw new MatchError('invalid','unknown command or incorrect argument count');
}

void main(process.argv.slice(2)).catch((error:unknown)=>{
  if (error instanceof MatchError) {
    console.error(JSON.stringify({ reason:error.reason,error:error.message,offset:error.offset }));
  } else {
    console.error(JSON.stringify({reason:'io',error:error instanceof Error ? error.message : String(error)}));
  }
  process.exitCode=1;
});
