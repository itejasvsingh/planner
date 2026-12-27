// Hundreds of made-up statements in random styles (date formats, columns, signs, order, how the PDF was made). The reader
// may leave out what it can't prove, but must never come back with a transaction that isn't there.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const jiti = require('jiti')(__filename);
const L = jiti(path.join(__dirname, '../lib/statementLedger.ts'));

/* eslint-disable */
let seed = 20261228;const rnd=()=>(seed=(seed*1103515245+12345)%2147483648)/2147483648;const pick=a=>a[Math.floor(rnd()*a.length)];const int=(a,b)=>a+Math.floor(rnd()*(b-a+1));
const M=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];const p2=n=>String(n).padStart(2,'0');
const DF=[d=>`${p2(d)}-11-2026`,d=>`${p2(d)}/11/26`,d=>`${p2(d)} Nov 2026`,d=>`${p2(d)}-Nov-26`,d=>`${p2(d)} Nov '26`,d=>`2026/11/${p2(d)}`,d=>`${p2(d)}.11.2026`];
const grp=n=>{let [i,f]=n.split('.');const last=i.slice(-3);let r=i.slice(0,-3).replace(/\B(?=(\d{2})+$)/g,',');return (r?r+',':'')+last+(f?'.'+f:'')};


test('random statements: nothing wrong, nearly all complete', () => {
  const wrong = [];
  let exact = 0;
for(let t=0;t < 400;t++){
 const df=pick(DF),cur=pick(['','','₹','Rs.','INR ']),short=cur&&rnd()<.4,style=pick(['two','two','signed','drcr','one']),order=pick(['dc','cd']),empty=pick(['','-','0.00']),cr=pick(['',' Cr',' CR',' (Cr)']),rev=rnd()<.15,open=rnd()<.6,head=rnd()<.9,sr=rnd()<.3,wrap=int(0,2),chop=pick(['cell','word','char']),gap=int(9,15);
 const f=v=>cur+grp(short?String(+v.toFixed(2)):v.toFixed(2));let bal=int(0,rnd()<.5?90000:900000)/1+int(0,99)/100;const start=bal;let d=1;const rows=[],truth=[];
 for(let i=0,n=int(1,14);i<n;i++){d=Math.min(30,d+int(0,3));const inn=bal<50||rnd()<.35;let a=int(1,inn?500000:Math.max(1,Math.floor(bal*60)))/100;if(rnd()<.3)a=Math.max(1,Math.round(a));if(!inn&&a>bal)a=1;bal=Math.round((bal+(inn?a:-a))*100)/100;
  const desc=pick(inn?[`UPI/CR/6307${int(10000000,99999999)}/SHOP ${int(1,99)}/x@ybl`,`Interest Cr. for ${p2(d)}-Nov-2026`,`NEFT-N${int(100000,999999)}-MEERA`,`IMPS/P2A/6307${int(10000000,99999999)}`]:[`UPI/DR/6307${int(10000000,99999999)}/SHOP ${int(1,99)}/x@ybl`,`NEFT-N${int(100000,999999)}-MEERA`,`POS 4321 STORE ${int(100,999)}.50 KG`,`ATM CASH ${int(1000,9999)}`,`IMPS/P2A/6307${int(10000000,99999999)}`,`EMI 12/24 LOAN ${int(100000,999999)}`]);
  rows.push({d,desc,inn,a,bal});truth.push(`2026-11-${p2(d)}|${inn?'income':'expense'}|${a}`)}
 if(rev)rows.reverse();
 const name=JSON.stringify({f:df(1),cur,short,style,open,head,rev,chop,wrap});const it=[];let y=780,pg=1;const put=(x,s,r)=>{if(!s)return;const w=s.length*4.6,x0=r?x-w:x,cw=4.6;const parts=chop==='cell'?[[s,0]]:[...s.matchAll(chop==='word'?/\S+/g:/\S/g)].map(m=>[m[0],m.index]);for(const [q,k] of parts)it.push({str:q,x:x0+k*cw,y,w:q.length*cw,page:pg})};
 put(40,'Statement of account for savings account from 01/11/2026 to 30/11/2026');y-=14;if(open){put(40,'Opening Balance');put(200,f(start));y-=20}
 const H=()=>{if(!head)return;if(sr)put(20,'No.');put(45,'Date');put(130,pick(['Narration','Particulars','Details','Description']));if(style==='two'){put(500,order==='dc'?'Withdrawals':'Deposits',true);put(590,order==='dc'?'Deposits':'Withdrawals',true)}else put(590,'Amount',true);put(690,'Balance',true);y-=16};H();
 rows.forEach((r,i)=>{if(y<90){pg++;y=780;H()}if(sr)put(22,String(i+1));put(45,df(r.d));put(130,r.desc);const o=f(r.a);if(style==='two'){const l=(order==='dc')!==r.inn;put(500,l?o:empty,true);put(590,l?empty:o,true)}else if(style==='signed')put(590,(r.inn?pick(['','+']):'-')+o,true);else if(style==='drcr')put(590,o+(r.inn?' Cr':' Dr'),true);else put(590,o,true);put(690,f(r.bal)+cr,true);for(let k=0;k<wrap;k++){y-=10;put(130,pick(['MORE TEXT 1,234.00','REF 998877','PAYMENT FROM APP']))}y-=gap+(wrap?6:0)});
 y-=20;put(40,'Closing Balance');put(200,f(bal));
 const g=L.readRows(it).rows.map(r=>`${r.date}|${r.type}|${r.amount}`);const left=[...truth];let bad=[];for(const x of g){const k=left.indexOf(x);if(k<0)bad.push(x);else left.splice(k,1)}
 if(bad.length)wrong.push(`${name} ${bad[0]}`);else if(!left.length)exact++}
  assert.deepEqual(wrong, []);
  assert.ok(exact >= 360, `${exact} of 400 complete`);
});
