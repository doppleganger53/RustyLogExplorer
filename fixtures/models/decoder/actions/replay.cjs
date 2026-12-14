'use strict';
// Usage: node replay.cjs <AW root> <RS 168> <RS 2620>
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const [aw,rs168,rs2620] = process.argv.slice(2);
const fx = path.resolve(__dirname, '../..');
const {checkModel, crc16, digest, resolveRuntime, runFirmware} = require(path.join(fx, 'simulator/runtime.cjs'));
const {tool} = require(path.join(fx, 'cases.cjs'));
const {rsPins} = require(path.join(fx, 'decoder/rf/manifest.json'));
function rs(release, root) {
  const jsFile = path.resolve(root, 'X20RS_FCC.js');
  const pin = rsPins[release];
  assert.equal(digest(fs.readFileSync(jsFile)), pin.js);
  assert.equal(digest(fs.readFileSync(path.resolve(root,'X20RS_FCC.wasm'))), pin.wasm);
  return {...pin, release, jsFile, boardWord:0x1581};
}
const boards = [
  ['aw', resolveRuntime(path.resolve(aw,'1.6.8')), resolveRuntime(path.resolve(aw,'26.2.0'))],
  ['rs', rs('1.6.8',rs168), rs('26.2.0',rs2620)],
];
const play = {type:'play_value', start:513, step:273, haptic:true};
const mixed = [
  {type:'play_file', filename:'sample', start:70, step:7, haptic:true},
  {type:'play_value', start:600, step:60, haptic:false},
  {type:'countdown_beep', start:11, step:3, haptic:true},
];
const cases = {control:[], countdown:[{...play,type:'countdown_value'}], single:[play], mixed};
const tags = ['countdown_value','countdown_beep','play_file','play_value'];
function fixture(rows, write) {
  const encoded = rows.map(({type,start,step,haptic,filename}) =>
    '{type='+type.toUpperCase()+',start='+start+',step='+step+',haptic='+Number(haptic)+(filename?',filename="'+filename+'"':'')+'}');
  const setter = write ? `
model.getTimer(1):name("After")
model.getTimer(1):start(321)
local s=assert(model.createSensor({type=SENSOR_TYPE_SPORT, module=0, band=1, subId=0, physId=3, appId=0x0900}))
s:name("Witness")
t:audioActions({${encoded.join(',')}})` : '';
  return tool(`local t=model.getTimer(0)
${setter}
print("FX",COUNTDOWN_VALUE,COUNTDOWN_BEEP,PLAY_FILE,PLAY_VALUE)
for _,r in ipairs(t:audioActions()) do
  print("FX",r.type,r.start,r.step,r.filename or "",tostring(r.haptic))
end`);
}
function normalize(bytes,boardWord) {
  const b = Buffer.from(bytes);
  b.fill(0,b.length-4);
  b.writeUInt32LE(b.length-16,8);
  b.writeUInt16LE(crc16(b.subarray(16)),14);
  checkModel(b,'0.1.37',boardWord);
  return b;
}
function actionBytes(rows) {
  const buffers = [Buffer.from([rows.length,0])];
  for (const {type,start,step,filename,haptic} of rows) {
    const part=Buffer.alloc(5);
    part[0]=tags.indexOf(type);
    part.writeUInt16LE(start,1);
    part.writeUInt16LE(step,3);
    buffers.push(part);
    if (type==='play_file') buffers.push(Buffer.from([filename.length]),Buffer.from(filename));
    buffers.push(Buffer.from([Number(haptic)]));
  }
  return Buffer.concat(buffers);
}
function checkDiagnostics(result,revision){
  assert(result.diagnostics.some(s=>s.includes(revision)));
  for(const op of ['read','write']) assert(result.diagnostics.some(s=>s.includes('ModelData::'+op)));
}
async function verifyBoard([board,native,oracle]) {
  const files = {};
  for (const [id,rows] of Object.entries(cases)) {
    const name = board+'-'+id;
    const capture=await runFirmware(native,{fixture:fixture(rows,true)});
    checkDiagnostics(capture,native.revision);
    const accept = [['0','1','2','3'], ...rows.map(row=>[tags.indexOf(row.type),row.start,row.step,row.filename||'',Number(row.haptic)].map(String))];
    assert.deepEqual(capture.accepted,accept);
    const data=normalize(capture.saved,native.boardWord);
    const reopened=await runFirmware(native,{input:data,fixture:fixture(rows,false)});
    checkDiagnostics(reopened,native.revision);
    assert.deepEqual(reopened.accepted,accept);
    assert(normalize(reopened.saved,native.boardWord).equals(data),name+' 1.6.8 resave');
    const converted=await runFirmware(oracle,{input:data,collectJson:true});
    checkDiagnostics(converted,oracle.revision);
    const {timers,telemetry,runTime}=converted.snapshot;
    assert.equal(runTime,0);
    assert.deepEqual(timers[0].audioActions,rows);
    assert.equal(timers[0].customStopCondition,0);
    assert.equal(timers[0].countingSource,null);
    assert.equal(timers[1].name,'After');
    assert.equal(timers[1].startValue,321);
    assert.equal(telemetry.sensors.length,1);
    const s=telemetry.sensors[0];
    assert.deepEqual([s.name,s.key.type,s.key.appId,s.key.subId],['Witness','sport',0x0900,0]);
    files[id]=data;
    compare(name,data);
  }
  const {control,countdown,single}=files;
  const at=control.findIndex((v,i)=>i>=16 && v!==single[i]);
  assert.equal(control.readUInt16LE(at),0);
  for (const [id,data] of Object.entries(files)) {
    const actions=actionBytes(cases[id]);
    const payload=Buffer.concat([control.subarray(16,at),actions,control.subarray(at+2)]);
    assert(payload.equals(data.subarray(16)),board+'-'+id+' exact inserted width and trailing section');
  }
  assert.deepEqual([...countdown].flatMap((b,i)=>i>=16 && b!==single[i]?[i]:[]),[at+2]);
  await verifyFunctions(board,native,oracle,single);
}

function compare(name,bytes) {
  assert(bytes.equals(fs.readFileSync(path.join(__dirname,name+'.bin'))),name);
  console.log(name,bytes.length,digest(bytes));
}

const getSeed=id=>fs.readFileSync(path.join(fx,id+'.bin'));
const cond=require(path.join(fx,'complex/telemetry.cjs')).telemetryCases.find(r=>r.id==='special-audio-wait-condition').fixture.actions;
const tap=(x,y)=>['tap',x,y];
const file=[tap(35,32),['scroll'],tap(530,450),tap(700,208)];
const pick=[tap(760,151),tap(405,302),tap(405,303),tap(35,32)];
const fs1={key:3,condition:{category:'function_switch',member:0}};
const empty={key:3,condition:null};
const fileValue={key:0,filename:'',haptic:true};
const suffix=getSeed('sf-screenshot').subarray(292,299);
assert.deepEqual([...suffix],[1,1,0,1,0,0,0]);
async function verifyFunctions(board,native,oracle,seed) {
 const normalizeBoard=input=>normalize(input,native.boardWord);
 assert.equal(seed.readUInt16LE(290),0);
 async function verify(name,input,expected,created) {
   const reopened=await runFirmware(native,{input});
   const bytes=normalizeBoard(reopened.saved);
   assert(bytes.equals(input),board+'-'+name+' reopen changed settings');
   const converted=await runFirmware(oracle,{input:bytes,collectJson:true});
   for (const result of [created,reopened,converted].filter(Boolean))
     for(const op of ['read','write']) assert(result.diagnostics.some(s=>s.includes('ModelData::'+op)));
   const {functions,timers,telemetry}=converted.snapshot;
   assert.equal(functions.length,created?1:2);
   assert.equal(functions[0].key,'play_audio');
   assert.deepEqual(functions[0].elements,expected);
   if(!created) assert.equal(functions[1].key,'screenshot');
   assert.deepEqual(timers[0].audioActions,[{type:'play_value',start:513,step:273,haptic:true}]);
   assert.equal(timers[1].name,'After');
   assert.equal(telemetry.sensors.length,1);
   assert.equal(telemetry.sensors[0].key.appId,0x0900);
   assert.equal(telemetry.sensors[0].name,'Witness');
   compare(board+'-'+name,bytes);
 }
 const nativeCases={};
 for(const [label,extra,val,expected] of [['unset',[],empty,'0300'],['fs1',pick,fs1,'030c000000']]){
   const capture=await runFirmware(native,{input:seed,fixture:{actions:[...cond,...extra,...file]}});
   const b=normalizeBoard(capture.saved);
   assert.equal(b.readUInt16LE(290),1);
   assert.equal(b.readUInt16LE(301),2);
   const end=303+expected.length/2+3;
   assert.equal(b.subarray(303,end).toString('hex'),expected+'000001');
   assert(b.subarray(end+8).equals(seed.subarray(292)));
   await verify(label,b,[val,fileValue],capture);
   nativeCases[label]={b,end};
 }
 const {b,end}=nativeCases.fs1;
 assert(b.subarray(16,304).equals(nativeCases.unset.b.subarray(16,304)));
 assert(b.subarray(308).equals(nativeCases.unset.b.subarray(305)));
 for(const count of [64,65,74]) {
   const elements=[],bytes=[];
   for(let i=0;i<count;i++) {
      if(i <= 63 && i % 7 === 0) {
        bytes.push(Buffer.from([3,10,0,5,0]));
        elements.push({key:3,condition:{category:'switch_position',member:5}});
      } else {
        const filename='cue'+String(i).padStart(2,'0'),haptic=i%2===0;
        bytes.push(Buffer.from([0,filename.length]),Buffer.from(filename),Buffer.from([Number(haptic)]));
        elements.push({key:0,filename,haptic});
      }
   }
   const combined=Buffer.concat([b.subarray(0,301),Buffer.from([count,0]),...bytes,b.subarray(end,end+8),suffix,b.subarray(end+8)]);
   combined.writeUInt16LE(2,290);
   await verify('sequence-'+count,normalizeBoard(combined),elements);
 }
}
Promise.all(boards.map(verifyBoard)).catch(error=>{
  console.error(error);
  process.exitCode=1;
});
