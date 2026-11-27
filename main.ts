import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, deflateRawSync, constants } from 'node:zlib';

// All searches are bounded by input sizes. No timing, randomness, or external tools.
const channels = [1, 0, 3, 1, 2, 0, 4];
const workspace=new Map();
let workspaceCapacity=0;
function buffer(name,n,Type){
  if(n>65536 && !name.startsWith('tokens'))n=Math.max(n,workspaceCapacity);
  let value=workspace.get(name);
  if(!value || value.length<n){value=new Type(n);workspace.set(name,value);}
  return value;
}
function predict(a, b, c) {
  const x = b - c, y = a - c;
  const aa = Math.abs(x), bb = Math.abs(y), cc = Math.abs(x + y);
  return aa <= bb && aa <= cc ? a : bb <= cc ? b : c;
}
function decode(file) {
  let w = 0, h = 0, ct = 0, palette = null, alpha = null;
  const chunks = [];
  for (let p = 8; p + 12 <= file.length;) {
    const n = file.readUInt32BE(p), tag = file.toString('ascii', p + 4, p + 8);
    const d = file.subarray(p + 8, p + 8 + n);
    if (tag === 'IHDR') {
      w = d.readUInt32BE(0); h = d.readUInt32BE(4); ct = d[9];
      if (d[8] !== 8 || d[12] !== 0 || !channels[ct]) throw Error('Unsupported PNG');
    } else if (tag === 'PLTE') palette = d;
    else if (tag === 'tRNS') alpha = d;
    else if (tag === 'IDAT') chunks.push(d);
    p += n + 12;
  }
  const b = channels[ct], stride = w * b;
  const raw = inflateSync(Buffer.concat(chunks));
  if (raw.length !== h * (stride + 1)) throw Error('Invalid scanlines');
  // Compact scanlines in place. Each output byte precedes its unread source,
  // while previous rows already occupy their final unfiltered positions.
  const s = raw.subarray(0, h * stride);
  for (let y = 0; y < h; y++) {
    const pos = y * stride, off = y * (stride + 1), t = raw[off];
    if (t > 4) throw Error('Invalid filter');
    if(t===0){s.set(raw.subarray(off+1,off+1+stride),pos);continue;}
    for (let x = 0; x < stride; x++) {
      const a = x < b ? 0 : s[pos + x - b];
      const u = y === 0 ? 0 : s[pos + x - stride];
      const c = y === 0 || x < b ? 0 : s[pos + x - stride - b];
      s[pos + x] = raw[off + x + 1] + (t === 0 ? 0 : t === 1 ? a : t === 2 ? u : t === 3 ? (a + u) >>> 1 : predict(a, u, c));
    }
  }
  if(ct===6)return {w,h,rgba:s};
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const k = i * b, o = i * 4;
    let r, g, blue, a = 255;
    if (ct === 6 || ct === 2) {
      r = s[k]; g = s[k + 1]; blue = s[k + 2];
      if (ct === 6) a = s[k + 3];
      else if (alpha && r === alpha[1] && g === alpha[3] && blue === alpha[5]) a = 0;
    } else if (ct === 3) {
      const idx = s[k];
      r = palette[idx * 3]; g = palette[idx * 3 + 1]; blue = palette[idx * 3 + 2];
      if (alpha && idx < alpha.length) a = alpha[idx];
    } else {
      r = g = blue = s[k];
      if (ct === 4) a = s[k + 1];
      else if (alpha && r === alpha[1]) a = 0;
    }
    rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = blue; rgba[o + 3] = a;
  }
  return { w, h, rgba };
}
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  for (let j = 0; j < 8; j++) i = (i >>> 1) ^ ((i & 1) ? 0xedb88320 : 0);
  return i >>> 0;
});
function chunk(tag, data) {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0); out.write(tag, 4, 4, 'ascii'); out.set(data, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < out.length - 4; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ out[i]) & 255];
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, out.length - 4);
  return out;
}
function png(w, h, f, z) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w, 0); header.writeUInt32BE(h, 4); header[8] = 8; header[9] = f.ct;
  const parts = [Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR', header)];
  if (f.palette) parts.push(chunk('PLTE', f.palette));
  if (f.alpha) parts.push(chunk('tRNS', f.alpha));
  parts.push(chunk('IDAT', z), chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}
function rowFilter(samples, offset, stride, bpp, y, t, out) {
  out[0] = t;
  if(t===0){out.set(samples.subarray(offset,offset+stride),1);return;}
  if(t===1){for(let x=0;x<stride;x++)out[x+1]=samples[offset+x]-(x<bpp?0:samples[offset+x-bpp]);return;}
  if(t===2){
    if(y===0)out.set(samples.subarray(offset,offset+stride),1);
    else for(let x=0;x<stride;x++)out[x+1]=samples[offset+x]-samples[offset+x-stride];
    return;
  }
  for (let x = 0; x < stride; x++) {
    const a = x < bpp ? 0 : samples[offset + x - bpp];
    const b = y === 0 ? 0 : samples[offset + x - stride];
    const c = y === 0 || x < bpp ? 0 : samples[offset + x - stride - bpp];
    out[x + 1] = samples[offset + x] - (t === 0 ? 0 : t === 1 ? a : t === 2 ? b : t === 3 ? (a + b) >>> 1 : predict(a, b, c));
  }
}
function forms(rgba) {
  let opaque = true, grey = true, key = -1, keyOK = true, counts = new Map();
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3];
    if (r !== g || r !== b) grey = false;
    const rgb = r * 65536 + g * 256 + b, word = rgb * 256 + a;
    if (a !== 255) {
      opaque = false;
      if (a !== 0 || (key !== -1 && key !== rgb)) keyOK = false;
      key = rgb;
    }
    if (counts) {
      counts.set(word, (counts.get(word) ?? 0) + 1);
      if (counts.size > 256) counts = null;
    }
  }
  if (keyOK && !opaque) {
    for (let i = 0; i < rgba.length; i += 4) {
      if (rgba[i + 3] === 255 && rgba[i] * 65536 + rgba[i + 1] * 256 + rgba[i + 2] === key) { keyOK = false; break; }
    }
  }
  const result = [];
  if (counts && !(grey && opaque)) {
    const entries = [...counts].map(([v, count]) => ({v, count, r: Math.floor(v / 16777216), g: (v >>> 16) & 255, b: (v >>> 8) & 255, a: v & 255}));
    for (let order = 0; order < 2; order++) {
      const sorted = entries.slice().sort((x,y) => (x.a === 255) - (y.a === 255) || (x.a !== 255 ? x.a - y.a : 0) || (order === 0 ? y.count - x.count : (299*x.r+587*x.g+114*x.b)-(299*y.r+587*y.g+114*y.b)) || x.v-y.v);
      const lookup = new Map(), palette = Buffer.alloc(sorted.length * 3);
      let lastAlpha = 0;
      sorted.forEach((e, i) => { lookup.set(e.v, i); palette.set([e.r,e.g,e.b],i*3); if (e.a !== 255) lastAlpha = i + 1; });
      const alpha = lastAlpha ? Buffer.from(sorted.slice(0,lastAlpha).map(e => e.a)) : null;
      const samples = new Uint8Array(rgba.length / 4);
      for (let i = 0; i < samples.length; i++) samples[i] = lookup.get(rgba[i*4]*16777216+rgba[i*4+1]*65536+rgba[i*4+2]*256+rgba[i*4+3]);
      result.push({ct:3, bpp:1, samples, palette, alpha});
    }
    if(!grey)return result;
  }
  const keyed = !opaque && keyOK;
  const ct = grey ? (opaque || keyed ? 0 : 4) : (opaque || keyed ? 2 : 6), bpp = channels[ct];
  let alpha = null;
  if (keyed) alpha = grey ? Buffer.from([0,key & 255]) : Buffer.from([0,key>>>16,0,(key>>>8)&255,0,key&255]);
  // RGBA is already in the required order, and filtering never mutates it.
  if(ct===6){result.push({ct,bpp,samples:rgba,palette:null,alpha:null});return result;}
  const samples = new Uint8Array(rgba.length / 4 * bpp);
  for (let i = 0, o = 0; i < rgba.length; i += 4) {
    samples[o++] = rgba[i];
    if (ct === 2 || ct === 6) { samples[o++] = rgba[i+1]; samples[o++] = rgba[i+2]; }
    if (ct === 4 || ct === 6) samples[o++] = rgba[i+3];
  }
  result.push({ct,bpp,samples,palette:null,alpha});
  return result;
}
function overhead(f) { return (f.palette ? f.palette.length+12 : 0) + (f.alpha ? f.alpha.length+12 : 0); }
function scanFilters(f, w, h) {
  const stride = w * f.bpp, step = stride + 1;
  const fixed = Array.from({length:5}, (_,i) => buffer('filter'+i,step*h,Uint8Array).subarray(0,step*h));
  const sum = buffer('filterSum',step*h,Uint8Array).subarray(0,step*h),pairs=buffer('filterPairs',step*h,Uint8Array).subarray(0,step*h);
  const seen = new Int32Array(65536);
  let stamp = 0;
  for (let y = 0; y < h; y++) {
    let sumCost = Infinity, pairCost = Infinity, st = 0, pt = 0;
    for (let t = 0; t < 5; t++) {
      const row = fixed[t].subarray(y*step,(y+1)*step);
      rowFilter(f.samples,y*stride,stride,f.bpp,y,t,row);
      let s = 0, p = 0; stamp++;
      for (let x = 1; x <= stride; x++) {
        const v = row[x]; s += v < 128 ? v : 256-v;
        if (x > 1) { const pair = row[x-1]*256+v; if (seen[pair] !== stamp) { seen[pair] = stamp; p++; } }
      }
      if (s < sumCost) { sumCost = s; st = t; }
      if (p < pairCost) { pairCost = p; pt = t; }
    }
    sum.set(fixed[st].subarray(y*step,(y+1)*step),y*step);
    pairs.set(fixed[pt].subarray(y*step,(y+1)*step),y*step);
  }
  return [...fixed,sum,pairs];
}
async function refine(f, w, h) {
  const stride = w*f.bpp, step = stride+1, raw = Buffer.alloc(step*h);
  const samples=Buffer.from(f.samples.buffer,f.samples.byteOffset,f.samples.length);
  const rows = Array.from({length:5}, () => Buffer.alloc(step));
  let previousWinner=0, rowsSinceDrain=0;
  for (let y = 0; y < h; y++) {
    const at = y*step, dictionary = raw.subarray(Math.max(0,at-16384),at);
    if(at>=16384+step && samples.subarray(y*stride,(y+1)*stride).equals(samples.subarray((y-1)*stride,y*stride)) && samples.subarray((y-1)*stride,y*stride).equals(samples.subarray((y-2)*stride,(y-1)*stride)) && dictionary.equals(raw.subarray(at-step-16384,at-step))){
      raw.set(rows[previousWinner],at);continue;
    }
    let winner = 0, cost = Infinity;
    for (let t = 0; t < 5; t++) {
      rowFilter(f.samples,y*stride,stride,f.bpp,y,t,rows[t]);
      const size = deflateRawSync(rows[t],{level:3,memLevel:6,dictionary}).length;
      if (size < cost) { cost = size; winner = t; }
    }
    raw.set(rows[winner],at);
    previousWinner=winner;
    // Bound pending native close callbacks by evaluated work, including when
    // repeated-row shortcuts happen to skip a fixed row-number boundary.
    if(++rowsSinceDrain===16){rowsSinceDrain=0;await new Promise(resolve=>setImmediate(resolve));}
  }
  return raw;
}

// RFC 1951 lengths and distances, expanded once for constant-time token costs.
const lengthBase = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const lengthBits = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const distanceBase = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const distanceBits = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
const lenSymbol = new Uint16Array(259), lenExtra = new Uint8Array(259);
const distSymbol = new Uint8Array(32769), distExtra = new Uint8Array(32769);
for (let l = 3, k = 0; l <= 258; l++) {
  while (k < 28 && lengthBase[k+1] <= l) k++;
  lenSymbol[l] = k+257; lenExtra[l] = lengthBits[k];
}
for (let d = 1, k = 0; d <= 32768; d++) {
  while (k < 29 && distanceBase[k+1] <= d) k++;
  distSymbol[d] = k; distExtra[d] = distanceBits[k];
}
const huffOrder=[],huffWeights=new Float64Array(571),huffParents=new Uint16Array(571),huffDepths=new Uint16Array(571);
function huffman(freq, limit = 15) {
  const order = huffOrder;order.length=0;
  for (let i = 0; i < freq.length; i++) if (freq[i]) order.push(i);
  const lengths = new Uint8Array(freq.length);
  if (order.length === 0) { lengths[0] = 1; return lengths; }
  if (order.length === 1) { lengths[order[0]] = 1; return lengths; }
  order.sort((a,b) => freq[a]-freq[b] || a-b);
  const n=order.length,weights=huffWeights,parent=huffParents,depths=huffDepths;depths[n*2-2]=0;
  for(let i=0;i<n;i++)weights[i]=freq[order[i]];
  let a=0,b=n,created=n;
  const take = () => {
    if(a<n && (b>=created || weights[a]<=weights[b]))return a++;
    return b++;
  };
  while(created<n*2-1){
    const l=take(),r=take();
    weights[created]=weights[l]+weights[r];parent[l]=parent[r]=created++;
  }
  let deepest=0;
  for(let i=n*2-3;i>=0;i--){
    depths[i]=depths[parent[i]]+1;
    if(i<n){lengths[order[i]]=depths[i];deepest=Math.max(deepest,depths[i]);}
  }
  if (deepest <= limit) return lengths;
  // Binary package merge gives an optimal length-limited prefix tree.
  const leaves=order.map(symbol=>({weight:freq[symbol],symbol,left:null,right:null}));
  let list = leaves;
  for (let depth = 1; depth < limit; depth++) {
    const packages = [];
    for (let i = 0; i+1 < list.length; i+=2) packages.push({weight:list[i].weight+list[i+1].weight,symbol:-1,left:list[i],right:list[i+1]});
    const merged = []; let i=0,j=0;
    while (i < leaves.length || j < packages.length) {
      if (i < leaves.length && (j === packages.length || leaves[i].weight <= packages[j].weight)) merged.push(leaves[i++]);
      else merged.push(packages[j++]);
    }
    list = merged;
  }
  lengths.fill(0);
  function count(node) { if (node.symbol >= 0) lengths[node.symbol]++; else {count(node.left);count(node.right);} }
  for (let i=0; i<2*leaves.length-2; i++) count(list[i]);
  return lengths;
}
function codes(lengths) {
  const counts = new Uint16Array(16), next = new Uint16Array(16), out = new Uint16Array(lengths.length);
  for (const n of lengths) counts[n]++;
  let value = 0;
  for (let n=1; n<=15; n++) { value=(value+(n===1?0:counts[n-1]))*2; next[n]=value; }
  for (let i=0;i<lengths.length;i++) {
    const n=lengths[i]; if (!n) continue;
    let v=next[n]++, r=0;
    for(let k=0;k<n;k++){r=r*2+(v&1);v>>>=1;}
    out[i]=r;
  }
  return out;
}
const codeOrder = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];
function dynamicTree(lf, df,retain=true) {
  const ll=huffman(lf), dd=huffman(df);
  let nl=286, nd=30;
  while(nl>257 && ll[nl-1]===0)nl--;
  while(nd>1 && dd[nd-1]===0)nd--;
  const sequence=[...ll.subarray(0,nl),...dd.subarray(0,nd)], runs=[], cf=new Uint32Array(19);let extras=0;
  function add(sym,extra=0,bits=0){if(retain)runs.push([sym,extra,bits]);cf[sym]++;extras+=bits;}
  for(let i=0;i<sequence.length;){
    const v=sequence[i]; let n=1;
    while(i+n<sequence.length && sequence[i+n]===v)n++;
    i+=n;
    if(v===0){
      while(n>=11){const k=Math.min(n,138);add(18,k-11,7);n-=k;}
      if(n>=3){add(17,n-3,3);n=0;}
      while(n-->0)add(0);
    }else{
      add(v);n--;
      while(n>=3){const k=Math.min(n,6);add(16,k-3,2);n-=k;}
      while(n-->0)add(v);
    }
  }
  const cl=huffman(cf,7); let nc=19;
  while(nc>4 && cl[codeOrder[nc-1]]===0)nc--;
  let cost=17+3*nc+extras;
  for(let s=0;s<19;s++)cost+=cf[s]*cl[s];
  for(let i=0;i<286;i++)cost+=lf[i]*ll[i];
  for(let i=0;i<30;i++)cost+=df[i]*dd[i];
  return {ll,dd,cl,nl,nd,nc,runs,cost};
}
class BitStream {
  data = []; value = 0; bits = 0;
  put(value,n) {
    this.value |= value << this.bits; this.bits+=n;
    while(this.bits>=8){this.data.push(this.value&255);this.value>>>=8;this.bits-=8;}
  }
  align(){if(this.bits)this.put(0,8-this.bits);}
}
const fixedLL=Uint8Array.from({length:288},(_,i)=>i<144?8:i<256?9:i<280?7:8);
const fixedDD=new Uint8Array(32).fill(5);
// Read native DEFLATE token positions without expanding a second pixel buffer.
function nativeDistances(z,distances,n){
  distances.fill(0,0,n);
  let at=2,bits=0,hold=0,pos=0;
  function take(n){
    while(bits<n){hold|=z[at++]<<bits;bits+=8;}
    const value=hold&((1<<n)-1);hold>>>=n;bits-=n;return value;
  }
  function tree(lengths){
    let width=1;for(const l of lengths)width=Math.max(width,l);
    const data=new Uint16Array(1<<width),canonical=codes(lengths);
    for(let s=0;s<lengths.length;s++)if(lengths[s]){
      const l=lengths[s],value=(s<<5)|l;
      for(let i=canonical[s];i<data.length;i+=1<<l)data[i]=value;
    }
    return {data,width,mask:data.length-1};
  }
  function symbol(t){
    while(bits<t.width){hold|=z[at++]<<bits;bits+=8;}
    const value=t.data[hold&t.mask],l=value&31;
    if(!l)throw Error('Invalid native Huffman code');
    hold>>>=l;bits-=l;return value>>>5;
  }
  let final=0;
  do{
    final=take(1);const mode=take(2);
    if(mode===0){
      take(bits&7);let count=take(16);take(16);pos+=count;
      while(count && bits>=8){take(8);count--;}
      at+=count;continue;
    }
    let lt,dt;
    if(mode===1){lt=tree(fixedLL);dt=tree(fixedDD);}
    else if(mode===2){
      const nl=take(5)+257,nd=take(5)+1,nc=take(4)+4,cl=new Uint8Array(19);
      for(let i=0;i<nc;i++)cl[codeOrder[i]]=take(3);
      const ct=tree(cl),lengths=new Uint8Array(nl+nd);let p=0;
      while(p<lengths.length){
        const s=symbol(ct);
        if(s<16)lengths[p++]=s;
        else {
          const count=s===16?take(2)+3:s===17?take(3)+3:take(7)+11;
          const value=s===16?lengths[p-1]:0;lengths.fill(value,p,p+count);p+=count;
        }
      }
      lt=tree(lengths.subarray(0,nl));dt=tree(lengths.subarray(nl));
    }else throw Error('Invalid native DEFLATE block');
    for(;;){
      const s=symbol(lt);if(s===256)break;
      if(s<256){pos++;continue;}
      const k=s-257,length=lengthBase[k]+take(lengthBits[k]),dc=symbol(dt),d=distanceBase[dc]+take(distanceBits[dc]);
      distances.fill(d,pos,pos+length);pos+=length;
    }
  }while(!final);
  if(pos!==n)throw Error('Native token length mismatch');
}
const thresholds=[3,6,12,24,64,130];
function matchTable(raw,seeds) {
  const n=raw.length,longest=buffer('longest',n,Uint16Array),distances=buffer('distances',n,Uint16Array);
  const subD=thresholds.map((_,i)=>buffer('subD'+i,n,Uint16Array));
  // Screening retains copies of its winners, so these six filter buffers are
  // free until the next image. Their byte storage fits length minus three.
  const subL=thresholds.map((_,i)=>buffer(i===5?'filterSum':'filter'+i,n,Uint8Array));
  longest.fill(0,0,n);for(const d of subD)d.fill(0,0,n);
  function put(p,l,d){
    // A longer, nearer match already covers every threshold this one could.
    if(l<3 || (l<=longest[p] && d>=distances[p]))return;
    if(l>longest[p] || (l===longest[p]&&d<distances[p])){longest[p]=l;distances[p]=d;}
    if(subD[0][p]===d && subL[0][p]===l-3)return;
    for(let k=0;k<thresholds.length&&thresholds[k]<=l;k++){
      const old=subD[k][p];
      if(!old || d<old || (d===old&&l>subL[k][p]+3)){subD[k][p]=d;subL[k][p]=l-3;}
    }
  }
  const previous=buffer('prev',65536,Int32Array),head=buffer('head',65536,Int32Array);head.fill(-1);
  const runs=buffer('runs',n,Uint16Array),runPrevious=buffer('runPrev',65536,Int32Array),runHead=buffer('runHead',65536,Int32Array),runAny=buffer('runAny',65536,Int32Array);runHead.fill(-1);runAny.fill(-1);
  const longHead=buffer('longHead',65536,Int32Array);longHead.fill(-1);
  const view=new DataView(raw.buffer,raw.byteOffset,raw.length);
  function extend(p,q,l,max){
    if(l<max && raw[p+l]===raw[q+l]){
      l++;
      while(l+4<=max && view.getUint32(p+l,true)===view.getUint32(q+l,true))l+=4;
      while(l<max && raw[p+l]===raw[q+l])l++;
    }
    return l;
  }
  const native=buffer('nativeD',n,Uint16Array);
  for(const z of seeds){
    nativeDistances(z,native,n);let rd=0,rl=0;
    for(let p=n-1;p>=0;p--){
      const d=native[p];if(!d){rd=0;rl=0;continue;}
      const l=extend(p,p-d,d===rd?Math.min(258,rl+1):1,Math.min(258,n-p));
      put(p,l,d);rd=d;rl=l;
    }
  }
  let rolling=0,factor=1;
  for(let i=0;i<8;i++){rolling=(Math.imul(rolling,31)+(raw[i]??0))>>>0;if(i<7)factor=Math.imul(factor,31);}
  for(let p=n-1;p>=0;p--)runs[p]=p+1<n && raw[p]===raw[p+1]?Math.min(258,runs[p+1]+1):1;
  // Native seeds supply long matches; keep additional collision searches short.
  const chain=n<=1200000?32:16;
  let oldLen=0,oldDist=0,runStart=0;
  for(let p=0;p+2<n;p++){
    if(p>0 && raw[p]!==raw[p-1])runStart=p;
    const hash=((raw[p]*251+raw[p+1])*251+raw[p+2])&65535;
    let q=head[hash];previous[p&65535]=q;head[hash]=p;
    if(runs[p]===258 && p>0 && raw[p-1]===raw[p]){
      // This is provably the nearest, maximum-length match. Maintain every
      // index for later positions, but avoid searching it again inside a run.
      put(p,258,1);oldLen=258;oldDist=1;
      const rh=(hash^Math.imul(258,40503))&65535;
      runPrevious[p&65535]=runHead[rh];runHead[rh]=p;
      runAny[rh]=p;
      if(p+8<=n){
        longHead[(rolling^(rolling>>>16))&65535]=p;
        rolling=(Math.imul((rolling-Math.imul(raw[p],factor))|0,31)+(raw[p+8]??0))>>>0;
      }
      continue;
    }
    const max=Math.min(258,n-p), floor=Math.max(0,p-32768);
    let best=longest[p]||2,dist=longest[p]?distances[p]:0,frontier=2;
    if(oldLen>3 && p>=oldDist){
      // A previous match remains valid, one byte shorter, at the next position.
      let l=oldLen-1;l=extend(p,p-oldDist,l,max);put(p,l,oldDist);
      if(l>best || (l===best&&oldDist<dist)){best=l;dist=oldDist;}
    }
    for(let steps=0;q>=floor && q>=0 && steps<chain;steps++,q=previous[q&65535]){
      const d=p-q;
      if(best===max && d>=dist)break;
      if(raw[q]!==raw[p] || raw[q+1]!==raw[p+1] || raw[q+2]!==raw[p+2])continue;
      if(frontier<max && raw[q+frontier]===raw[p+frontier]){
        let l=d===dist?best:Math.max(3,Math.min(runs[p],runs[q]));
        l=extend(p,q,l,max);
        if(l>frontier){
          put(p,l,d);frontier=l;
          if(l>best || (l===best && d<dist)){best=l;dist=d;}
        }
      }
      if(frontier===max)break;
      // Within the current constant run, all older starts have the same
      // match end and a greater distance than its nearest start. Skip them.
      if(q>=runStart && runs[p]>=3){if(runStart<floor)break;q=runStart;}
    }
    // A second index distinguishes the ends of long constant runs. Otherwise
    // hundreds of identical three-byte hashes can hide a matching earlier row.
    if(runs[p]>=3){
      const base=(hash^Math.imul(runs[p],40503))&65535,any=runAny[base];runAny[base]=p;
      if(any>=floor && any>=0 && runs[any]===runs[p] && raw[any]===raw[p] && runs[p]>best){best=runs[p];dist=p-any;}
      // A longer match must also agree on the first byte after the run.
      const rh=(base^(runs[p]<258?Math.imul(raw[p+runs[p]]??0,167):0))&65535;
      let q=runHead[rh];runPrevious[p&65535]=q;runHead[rh]=p;
      for(let steps=0;q>=floor && q>=0 && steps<chain;steps++,q=runPrevious[q&65535]){
        const d=p-q;
        if(best===max && d>=dist)break;
        if(runs[q]!==runs[p] || raw[q]!==raw[p] || raw[q+Math.min(best,max-1)]!==raw[p+Math.min(best,max-1)])continue;
        let l=runs[p];
        l=extend(p,q,l,max);
        if(l>best || (l===best && d<dist)){best=l;dist=d;}
      }
    }
    if(p+8<=n){
      const key=(rolling^(rolling>>>16))&65535,q=longHead[key];longHead[key]=p;
      if(q>=floor && q>=0 && (best<max || p-q<dist)){
        let l=p-q===dist?best:Math.min(runs[p],runs[q]);
        l=extend(p,q,l,max);
        // The hash is only an index, so verify the skipped prefix as well.
        if(l>=8){
          let valid=true;for(let j=0;j<Math.min(8,l);j++)if(raw[p+j]!==raw[q+j]){valid=false;break;}
          if(valid){
            if(l>best || (l===best && p-q<dist)){best=l;dist=p-q;}
            put(p,l,p-q);
          }
        }
      }
      rolling=(Math.imul((rolling-Math.imul(raw[p],factor))|0,31)+(raw[p+8]??0))>>>0;
    }
    put(p,best,dist);
    oldLen=best;oldDist=dist;
  }
  return {longest,distances,subD,subL};
}
function frequencies(tokens) {
  const lf=new Uint32Array(286),df=new Uint32Array(30);lf[256]=1;
  for(let i=0;i<tokens.count;i++){
    if(tokens.d[i]){lf[lenSymbol[tokens.v[i]]]++;df[distSymbol[tokens.d[i]]]++;}
    else lf[tokens.v[i]]++;
  }
  return {lf,df};
}
function greedy(raw,m) {
  let v=buffer('tokensV',Math.min(raw.length,262144),Uint16Array),d=buffer('tokensD',Math.min(raw.length,262144),Uint16Array),count=0;
  for(let p=0;p<raw.length;){
    if(count===v.length){const nv=buffer('tokensV',Math.min(raw.length,v.length*2),Uint16Array),nd=buffer('tokensD',Math.min(raw.length,d.length*2),Uint16Array);nv.set(v);nd.set(d);v=nv;d=nd;}
    const l=m.longest[p];
    if(l>=3 && !(p+1<raw.length && m.longest[p+1]>l+1)){v[count]=l;d[count++]=m.distances[p];p+=l;}
    else {v[count]=raw[p++];d[count++]=0;}
  }
  return {v,d,count};
}
const parseLengths=lengthBase;
function optimal(raw,m,ll,dd) {
  // Matching is complete: its run lengths and native seed distances are dead.
  // Reuse those buffers for DP decisions instead of retaining two more arrays.
  const n=raw.length,cost=buffer('cost',512,Int32Array),choice=buffer('runs',n,Uint16Array),distance=buffer('nativeD',n,Uint16Array);cost[n&511]=0;
  const lc=new Uint8Array(259),dc=new Uint8Array(32769);
  for(let l=3;l<=258;l++)lc[l]=(ll[lenSymbol[l]]||120)+lenExtra[l]*8;
  for(let d=1;d<=32768;d++)dc[d]=(dd[distSymbol[d]]||120)+distExtra[d]*8;
  const minOther=new Uint8Array(259),minAll=new Uint8Array(259);
  for(let l=3,cheapest=255,k=0;l<=258;l++){
    while(k<parseLengths.length && parseLengths[k]<l){cheapest=Math.min(cheapest,lc[parseLengths[k++]]);}
    minOther[l]=cheapest;minAll[l]=Math.min(cheapest,lc[l]);
  }
  const queue=new Int32Array(512);let front=0,back=0;
  for(let p=n-1;p>=0;p--){
    if(p+3<=n){
      while(front!==back && queue[front&511]>p+258)front++;
      while(front!==back && cost[queue[(back-1)&511]&511]>=cost[(p+3)&511])back--;
      queue[back++&511]=p+3;
    }
    let best=cost[(p+1)&511]+(ll[raw[p]]||120), length=1, dist=0;
    if(m.longest[p]>=3){
    let previous=0,k=0,cheapest=0x7fffffff,cheapestLength=3;
    for(let which=0;which<=thresholds.length;which++){
      const d=which===thresholds.length?m.distances[p]:m.subD[which][p];if(!d)continue;
      const max=which===thresholds.length?m.longest[p]:m.subL[which][p]+3,pair=(d<<9)|max;
      if(pair===previous)continue;previous=pair;
      if(max<3)continue;
      const db=dc[d],future=cost[queue[front&511]&511];
      if(future+minAll[max]+db>=best)continue;
      const full=lc[max]+db+cost[(p+max)&511];
      if(full<best && full<future+minOther[max]+db){best=full;length=max;dist=d;continue;}
      // Distinct sub-length entries have increasing lengths: an earlier
      // cheaper entry would otherwise also qualify for this threshold.
      // Share the prefix minimum instead of scanning it for every distance.
      while(k<parseLengths.length && parseLengths[k]<=max){
        const l=parseLengths[k++],price=lc[l]+cost[(p+l)&511];
        if(price<cheapest){cheapest=price;cheapestLength=l;}
      }
      if(cheapest+db<best){best=cheapest+db;length=cheapestLength;dist=d;}
      const c=lc[max]+db+cost[(p+max)&511];
      if(c<best){best=c;length=max;dist=d;}
    }
    }
    cost[p&511]=best;choice[p]=length;distance[p]=dist;
  }
  let v=buffer('tokensV',Math.min(n,262144),Uint16Array),d=buffer('tokensD',Math.min(n,262144),Uint16Array),count=0;
  for(let p=0;p<n;){
    if(count===v.length){const nv=buffer('tokensV',Math.min(n,v.length*2),Uint16Array),nd=buffer('tokensD',Math.min(n,d.length*2),Uint16Array);nv.set(v);nd.set(d);v=nv;d=nd;}
    const l=choice[p];v[count]=l===1?raw[p]:l;d[count++]=distance[p];p+=l;
  }
  return {v,d,count};
}
function splitBlocks(tokens) {
  const {v,d,count}=tokens, positions=new Uint32Array(count+1);
  const ls=new Uint16Array(count),ds=new Uint8Array(count),extra=new Uint8Array(count);
  for(let i=0;i<count;i++){
    positions[i+1]=positions[i]+(d[i]?v[i]:1);
    ls[i]=d[i]?lenSymbol[v[i]]:v[i];
    if(d[i]){ds[i]=distSymbol[d[i]];extra[i]=lenExtra[v[i]]+distExtra[d[i]];}
  }
  const step=Math.max(256,Math.floor(count/384)), boundaries=[0];
  for(let i=step;i<count;i+=step)boundaries.push(i);
  boundaries.push(count);
  // Histograms at candidate boundaries make evaluating a split independent of bytes.
  const prefixL=[],prefixD=[],prefixE=[0];let lf=new Uint32Array(286),df=new Uint32Array(30),e=0,b=0;
  for(let i=0;i<=count;i++){
    if(i===boundaries[b]){prefixL.push(lf.slice());prefixD.push(df.slice());prefixE[b]=e;b++;}
    if(i<count){lf[ls[i]]++;if(d[i])df[ds[i]]++;e+=extra[i];}
  }
  const cache=new Map();
  function block(a,b){
    const key=a*1024+b;if(cache.has(key))return cache.get(key);
    const l=new Uint32Array(286),dist=new Uint32Array(30);
    let fixed=3+7;
    for(let i=0;i<286;i++){l[i]=prefixL[b][i]-prefixL[a][i];fixed+=l[i]*fixedLL[i];}
    for(let i=0;i<30;i++){dist[i]=prefixD[b][i]-prefixD[a][i];fixed+=dist[i]*5;}
    l[256]=1;
    const tree=dynamicTree(l,dist,false), extras=prefixE[b]-prefixE[a];
    fixed+=extras;
    const dynamic=tree.cost+extras;
    const from=positions[boundaries[a]],to=positions[boundaries[b]],bytes=to-from;
    const stored=bytes*8+Math.max(1,Math.ceil(bytes/65535))*40;
    const mode=dynamic<=fixed && dynamic<=stored?2:fixed<=stored?1:0;
    const result={a,b,start:boundaries[a],end:boundaries[b],from,to,mode,cost:Math.min(dynamic,fixed,stored)};
    cache.set(key,result);return result;
  }
  function divide(a,b){
    const whole=block(a,b);let best=whole.cost,cut=-1;
    for(let k=a+1;k<b;k++){
      const cost=block(a,k).cost+block(k,b).cost;
      if(cost<best){best=cost;cut=k;}
    }
    return cut<0?[whole]:[...divide(a,cut),...divide(cut,b)];
  }
  return divide(0,boundaries.length-1).map(block=>{
    const l=new Uint32Array(286),d=new Uint32Array(30);
    for(let i=0;i<286;i++)l[i]=prefixL[block.b][i]-prefixL[block.a][i];l[256]=1;
    for(let i=0;i<30;i++)d[i]=prefixD[block.b][i]-prefixD[block.a][i];
    return {...block,tree:dynamicTree(l,d)};
  });
}
function emitDeflate(raw,tokens,blocks) {
  const writer=new BitStream();
  for(let bi=0;bi<blocks.length;bi++){
    const block=blocks[bi],final=bi===blocks.length-1;
    if(block.mode===0){
      let at=block.from;
      do{
        const end=Math.min(at+65535,block.to),n=end-at;
        writer.put(final && end===block.to?1:0,1);writer.put(0,2);writer.align();
        writer.put(n,16);writer.put((~n)&65535,16);
        for(let p=at;p<end;p++)writer.put(raw[p],8);
        at=end;
      }while(at<block.to);
      continue;
    }
    writer.put(final?1:0,1);writer.put(block.mode,2);
    let ll,dd;
    if(block.mode===2){
      const tree=block.tree;ll=tree.ll;dd=tree.dd;
      writer.put(tree.nl-257,5);writer.put(tree.nd-1,5);writer.put(tree.nc-4,4);
      for(let i=0;i<tree.nc;i++)writer.put(tree.cl[codeOrder[i]],3);
      const cc=codes(tree.cl);
      for(const [sym,value,bits] of tree.runs){writer.put(cc[sym],tree.cl[sym]);writer.put(value,bits);}
    }else{ll=fixedLL;dd=fixedDD;}
    const lc=codes(ll),dc=codes(dd);
    for(let i=block.start;i<block.end;i++){
      const value=tokens.v[i],d=tokens.d[i];
      if(d){
        const l=lenSymbol[value],ds=distSymbol[d];
        writer.put(lc[l],ll[l]);writer.put(value-lengthBase[l-257],lenExtra[value]);
        writer.put(dc[ds],dd[ds]);writer.put(d-distanceBase[ds],distExtra[d]);
      }else writer.put(lc[value],ll[value]);
    }
    writer.put(lc[256],ll[256]);
  }
  writer.align();
  let a=1,b=0;
  for(let p=0;p<raw.length;){const end=Math.min(raw.length,p+4096);for(;p<end;p++){a+=raw[p];b+=a;}a%=65521;b%=65521;}
  const out=Buffer.alloc(writer.data.length+6);out[0]=0x78;out[1]=0xda;out.set(writer.data,2);out.writeUInt32BE((b*65536+a)>>>0,out.length-4);
  return out;
}
function customDeflate(raw,seeds) {
  if(raw.length===0)return emitDeflate(raw,{v:[],d:[],count:0},[{mode:1,start:0,end:0}]);
  const m=matchTable(raw,seeds);let tokens=greedy(raw,m),previousLL=null,previousDD=null;
  // Small filtered streams can afford one additional cached-match DP pass.
  const iterations=raw.length<=1200000?3:2;
  for(let i=0;i<iterations;i++){
    const f=frequencies(tokens);
    function entropy(freq){
      let total=0;for(const n of freq)total+=n;
      const out=new Uint8Array(freq.length);
      for(let k=0;k<freq.length;k++)out[k]=freq[k]?Math.max(1,Math.min(120,Math.round(8*Math.log2(total/freq[k])))):120;
      return out;
    }
    const ll=entropy(f.lf),dd=entropy(f.df);
    if(previousLL && ll.every((v,k)=>v===previousLL[k]) && dd.every((v,k)=>v===previousDD[k]))break;
    tokens=optimal(raw,m,ll,dd);
    previousLL=ll;previousDD=dd;
  }
  const blocks=splitBlocks(tokens);
  return emitDeflate(raw,tokens,blocks);
}
async function squeeze(image) {
  const {w,h,rgba} = image;
  workspaceCapacity=Math.max(workspaceCapacity,h*(w*4+1)+1);
  let best = null;
  const screens = [];
  function sameSamples(a,b){return a.bpp===b.bpp && a.samples.length===b.samples.length && Buffer.from(a.samples.buffer,a.samples.byteOffset,a.samples.length).equals(Buffer.from(b.samples.buffer,b.samples.byteOffset,b.samples.length));}
  let cheap=[];
  for(const f of forms(rgba)){
    const raws=scanFilters(f,w,h),zero=Buffer.from(raws[0]),z=deflateSync(zero,{level:6});
    screens.push({f,raw:zero,z,size:z.length+overhead(f)});
    const local=raws.map((raw,path)=>({f,path,size:deflateSync(raw,{level:2}).length+overhead(f),raw}));
    const selected=[...cheap,...local].sort((a,b)=>a.size-b.size).slice(0,2);
    cheap=selected.map(entry=>cheap.includes(entry)?entry:{...entry,raw:entry.path===0?zero:Buffer.from(entry.raw)});
  }
  for(const candidate of cheap){
    if(candidate.path===0)continue;
    const index=screens.findIndex(s=>s.f===candidate.f),z=deflateSync(candidate.raw,{level:6}),size=z.length+overhead(candidate.f);
    if(size<screens[index].size)screens[index]={f:candidate.f,raw:candidate.raw,z,size};
  }
  screens.sort((a,b) => a.size-b.size);
  best = screens[0];
  const refined=[];
  for (const candidate of screens.slice(0,2)) {
    if (candidate.size > screens[0].size*1.015) continue;
    const equivalent=refined.find(s=>sameSamples(s.f,candidate.f));
    const raw = equivalent?equivalent.raw:await refine(candidate.f,w,h), z = equivalent?equivalent.z:deflateSync(raw,{level:6});
    refined.push({f:candidate.f,raw,z});
    const size = z.length+overhead(candidate.f);
    if (size < best.size) best = {f:candidate.f,raw,z,size};
  }
  const seeds=[best.z];
  for (const strategy of [constants.Z_DEFAULT_STRATEGY,constants.Z_FILTERED]) {
    const z = deflateSync(best.raw,{level:9,memLevel:9,strategy});
    if(strategy===constants.Z_DEFAULT_STRATEGY)seeds.push(z);
    if (z.length < best.z.length) best.z = z;
  }
  const custom=customDeflate(best.raw,seeds);
  if(custom.length<best.z.length)best.z=custom;
  return png(w,h,best.f,best.z);
}

const input = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const output = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(input).sort()) {
  const image = decode(readFileSync(join(input, id, 'image.png')));
  const result = await squeeze(image);
  mkdirSync(join(output, id), { recursive: true });
  writeFileSync(join(output, id, 'image.png'), result);
  // Drain native close callbacks between independent images. This never
  // selects or budgets compression work; all searches remain input-bounded.
  await new Promise(resolve=>setImmediate(resolve));
}
