import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {sqliteFixture} from '../helpers/sqlite-d1.mjs';
import {createD1ActionStore} from '../helpers/user-composition.mjs';
import {actionCallForUser as actionCall} from '../helpers/user-composition.mjs';
const now='2026-10-03T00:00:00.000Z';
test('perspective migration preserves populated action/catalog/receipt/identity data and user-scoped keys',async t=>{
 const fixture=sqliteFixture({beforePerspectiveMigration:true});t.after(()=>fixture.sql.close());const {sql}=fixture;
 const action=crypto.randomUUID(),project=crypto.randomUUID(),tag=crypto.randomUUID(),operation=crypto.randomUUID();
 for(const user of ['A','B']){
  sql.prepare('INSERT INTO actions(owner,id,title,revision,status,notes,"order",flagged,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(user,action,user+' action',1,'active','exact notes',3,1,now,now);
  sql.prepare('INSERT INTO projects VALUES(?,?,?,?,?,?,?)').run(user,project,'Project',null,1,now,now);
  sql.prepare('INSERT INTO tags VALUES(?,?,?,?,?,?,?)').run(user,tag,'Tag',null,1,now,now);
  sql.prepare('INSERT INTO action_tags VALUES(?,?,?,?)').run(user,action,tag,1);
  sql.prepare('INSERT INTO catalog_identity_ledger VALUES(?,?,?,?)').run(user,'project',project,1);
  sql.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?,?,?,?)').run(user,operation,'retained input','{}','{}',0,1,null,now);
 }
 const tables=['actions','projects','tags','action_tags','catalog_identity_ledger','operations'];
 const before=Object.fromEntries(tables.map(table=>[table,sql.prepare('SELECT * FROM '+table+' ORDER BY owner').all()]));
 sql.exec(readFileSync('drizzle/0010_ambiguous_umar.sql','utf8'));
 assert.deepEqual(Object.fromEntries(tables.map(table=>[table,sql.prepare('SELECT * FROM '+table+' ORDER BY owner').all()])),before);
 const pid=crypto.randomUUID();for(const user of ['A','B'])sql.prepare('INSERT INTO perspectives VALUES(?,?,?,?,?,?,?,?)').run(user,pid,user+' view','{}',1,1,now,now);
 assert.throws(()=>sql.prepare('INSERT INTO perspectives VALUES(?,?,?,?,?,?,?,?)').run('A',pid,'Duplicate','{}',1,1,now,now),/UNIQUE/);
 for(const [filter,version] of [['[]',1],['invalid',1],['{}',2]])assert.throws(()=>sql.prepare('INSERT INTO perspectives VALUES(?,?,?,?,?,?,?,?)').run('A',crypto.randomUUID(),'Bad',filter,version,1,now,now));
 sql.exec(readFileSync('drizzle/0011_catalog_descriptions.sql','utf8'));sql.exec(readFileSync('drizzle/0013_project_order.sql','utf8'));sql.exec(readFileSync('drizzle/0016_tag_order.sql','utf8'));
 const versionedTables=['actions','projects','tags','action_tags','catalog_identity_ledger','operations','perspectives'];
 const versionedBefore=Object.fromEntries(versionedTables.map(table=>[table,sql.prepare('SELECT * FROM '+table+' ORDER BY owner').all()]));
 sql.exec(readFileSync('drizzle/0017_vengeful_blonde_phantom.sql','utf8'));
 assert.deepEqual(Object.fromEntries(versionedTables.map(table=>[table,sql.prepare('SELECT * FROM '+table+' ORDER BY owner').all()])),versionedBefore);
 for(const [filter,version] of [['[]',1],['invalid',1],['{}',3]])assert.throws(()=>sql.prepare('INSERT INTO perspectives VALUES(?,?,?,?,?,?,?,?,?)').run('A',crypto.randomUUID(),'Bad','',filter,version,1,now,now));
 sql.exec(readFileSync('drizzle/0018_action_metadata.sql','utf8'));sql.exec(readFileSync('drizzle/0019_perspective_view.sql','utf8'));
 const store=createD1ActionStore(fixture.db),ports={store,clock:()=>now,newId:()=>crypto.randomUUID()};
 assert.equal((await actionCall(ports,'A','query_perspective',{id:pid})).perspective.name,'A view');assert.equal((await actionCall(ports,'B','query_perspective',{id:pid})).perspective.name,'B view');
 const baseline=await actionCall(ports,'A','get_change_cursor',{}),legacyRequest={schemaVersion:2,operationId:crypto.randomUUID(),expectedRevision:1,kind:'perspective_edit',payload:{id:pid,name:'Version one edit'}};
 const legacyResult=await actionCall(ports,'A','apply_change',legacyRequest);assert.equal(legacyResult.revision,2);assert.equal((await store.readSnapshot('B')).perspectives[0].name,'B view');
 assert.equal((await actionCall(ports,'A','operation_status',{operationId:legacyRequest.operationId})).status,'applied');
 // A receipt can only be written through the store once 0019 supplies the view column, so the rebuild 0017 performs is
 // applied again here: the saved receipt and the perspective rows then cross the same table rebuild as in production.
 const legacyTables=['perspectives','operations'],crossedBefore=Object.fromEntries(legacyTables.map(table=>[table,sql.prepare('SELECT '+(table==='perspectives'?'owner,id,name,description,filter,definition_version,revision,created_at,updated_at':'*')+' FROM '+table+' ORDER BY owner').all()]));
 sql.exec(readFileSync('drizzle/0017_vengeful_blonde_phantom.sql','utf8'));
 assert.deepEqual(Object.fromEntries(legacyTables.map(table=>[table,sql.prepare('SELECT '+(table==='perspectives'?'owner,id,name,description,filter,definition_version,revision,created_at,updated_at':'*')+' FROM '+table+' ORDER BY owner').all()])),crossedBefore,'the rebuild preserves the saved rows and the retained receipt');
 sql.exec(readFileSync('drizzle/0019_perspective_view.sql','utf8'));
 assert.equal(sql.prepare('SELECT view FROM perspectives').all().every(row=>row.view===null),true);
 const replay=await actionCall(ports,'A','apply_change',legacyRequest);assert.equal(replay.revision,2);assert.equal(replay.perspectives[0].definition_version,1);
 assert.equal((await actionCall(ports,'A','operation_status',{operationId:legacyRequest.operationId})).status,'applied','the receipt still replays after crossing the rebuild');
 const query={where:{not:{field:'project_id',op:'in',values:[project]}}},versionedRequest={schemaVersion:2,operationId:crypto.randomUUID(),expectedRevision:2,kind:'perspective_edit',payload:{id:pid,query}};
 const result=await actionCall(ports,'A','apply_change',versionedRequest);assert.equal(result.revision,3);assert.equal(result.perspectives[0].definition_version,2);assert.deepEqual(result.perspectives[0].query,{where:{not:{field:'project_id',op:'in',values:[project],include_descendants:true}}});
 const legacyReplayAfterUpgrade=await actionCall(ports,'A','apply_change',legacyRequest);assert.equal(legacyReplayAfterUpgrade.revision,3);assert.equal(legacyReplayAfterUpgrade.perspectives[0].definition_version,2);assert.deepEqual(legacyReplayAfterUpgrade.perspectives[0].query,{where:{not:{field:'project_id',op:'in',values:[project],include_descendants:true}}});assert.equal((await actionCall(ports,'A','operation_status',{operationId:legacyRequest.operationId})).status,'applied');
 const feed=await actionCall(ports,'A','get_changes',{cursor:baseline.cursor,page_size:100});assert.equal(feed.changes.length,2);assert.equal(feed.changes[0].changes.perspectives[0].after.definition_version,1);assert.equal(feed.changes[1].changes.perspectives[0].before.definition_version,1);assert.equal(feed.changes[1].changes.perspectives[0].after.definition_version,2);
 const undone=await actionCall(ports,'A','undo_change',{schemaVersion:2,operationId:crypto.randomUUID(),expectedRevision:3,undoOf:versionedRequest.operationId});assert.equal(undone.revision,4);assert.equal(undone.perspectives[0].definition_version,1);assert.deepEqual(undone.perspectives[0].filter,{});
 assert.equal((await store.readSnapshot('B')).perspectives[0].definition_version,1);
});
