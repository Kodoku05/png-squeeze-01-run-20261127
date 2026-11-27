import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, constants } from 'node:zlib';

// All searches are bounded by input sizes. No timing, randomness, or external tools.
const channels = [1, 0, 3, 1, 2, 0, 4];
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
  const s = new Uint8Array(h * stride);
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
  if (counts) {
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
  }
  const keyed = !opaque && keyOK;
  const ct = grey ? (opaque || keyed ? 0 : 4) : (opaque || keyed ? 2 : 6), bpp = channels[ct];
  let alpha = null;
  if (keyed) alpha = grey ? Buffer.from([0,key & 255]) : Buffer.from([0,key>>>16,0,(key>>>8)&255,0,key&255]);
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
  const fixed = Array.from({length:5}, () => Buffer.alloc(step*h));
  const sum = Buffer.alloc(step*h), pairs = Buffer.alloc(step*h);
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
function refine(f, w, h) {
  const stride = w*f.bpp, step = stride+1, raw = Buffer.alloc(step*h);
  const samples=Buffer.from(f.samples.buffer,f.samples.byteOffset,f.samples.length);
  const rows = Array.from({length:5}, () => Buffer.alloc(step));
  let previousWinner=0;
  for (let y = 0; y < h; y++) {
    const at = y*step, dictionary = raw.subarray(Math.max(0,at-32768),at);
    if(at>=32768+step && samples.subarray(y*stride,(y+1)*stride).equals(samples.subarray((y-1)*stride,y*stride)) && samples.subarray((y-1)*stride,y*stride).equals(samples.subarray((y-2)*stride,(y-1)*stride)) && dictionary.equals(raw.subarray(at-step-32768,at-step))){
      raw.set(rows[previousWinner],at);continue;
    }
    let winner = 0, cost = Infinity;
    for (let t = 0; t < 5; t++) {
      rowFilter(f.samples,y*stride,stride,f.bpp,y,t,rows[t]);
      const size = deflateSync(rows[t],{level:4,memLevel:9,dictionary}).length;
      if (size < cost) { cost = size; winner = t; }
    }
    raw.set(rows[winner],at);
    previousWinner=winner;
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
function huffman(freq, limit = 15) {
  const order = [];
  for (let i = 0; i < freq.length; i++) if (freq[i]) order.push(i);
  const lengths = new Uint8Array(freq.length);
  if (order.length === 0) { lengths[0] = 1; return lengths; }
  if (order.length === 1) { lengths[order[0]] = 1; return lengths; }
  order.sort((a,b) => freq[a]-freq[b] || a-b);
  const n=order.length,weights=new Float64Array(n*2-1),parent=new Uint16Array(n*2-1),depths=new Uint16Array(n*2-1);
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
function dynamicTree(lf, df) {
  const ll=huffman(lf), dd=huffman(df);
  let nl=286, nd=30;
  while(nl>257 && ll[nl-1]===0)nl--;
  while(nd>1 && dd[nd-1]===0)nd--;
  const sequence=[...ll.subarray(0,nl),...dd.subarray(0,nd)], runs=[], cf=new Uint32Array(19);
  function add(sym,extra=0,bits=0){ runs.push([sym,extra,bits]); cf[sym]++; }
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
  let cost=17+3*nc;
  for(const [s,,bits] of runs)cost+=cl[s]+bits;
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
function matchTable(raw) {
  const n=raw.length, longest=new Uint16Array(n), distances=new Uint16Array(n), nearLen=new Uint16Array(n), nearDist=new Uint16Array(n);
  const midLen=[new Uint16Array(n),new Uint16Array(n)], midDist=[new Uint16Array(n),new Uint16Array(n)];
  const previous=new Int32Array(n), head=new Int32Array(65536);head.fill(-1);
  const runs=new Uint16Array(n),runPrevious=new Int32Array(n),runHead=new Int32Array(65536),runAny=new Int32Array(65536);runHead.fill(-1);runAny.fill(-1);
  const longHead=new Int32Array(65536);longHead.fill(-1);
  let rolling=0,factor=1;
  for(let i=0;i<8;i++){rolling=(Math.imul(rolling,31)+(raw[i]??0))>>>0;if(i<7)factor=Math.imul(factor,31);}
  for(let p=n-1;p>=0;p--)runs[p]=p+1<n && raw[p]===raw[p+1]?Math.min(258,runs[p+1]+1):1;
  const chain=n<=1200000?256:n<=2500000?128:64;
  let oldLen=0,oldDist=0,runStart=0;
  for(let p=0;p+2<n;p++){
    if(p>0 && raw[p]!==raw[p-1])runStart=p;
    const hash=((raw[p]*251+raw[p+1])*251+raw[p+2])&65535;
    let q=head[hash];previous[p]=q;head[hash]=p;
    if(runs[p]===258 && p>0 && raw[p-1]===raw[p]){
      // This is provably the nearest, maximum-length match. Maintain every
      // index for later positions, but avoid searching it again inside a run.
      longest[p]=258;distances[p]=1;oldLen=258;oldDist=1;
      const rh=(hash^Math.imul(258,40503))&65535;
      runPrevious[p]=runHead[rh];runHead[rh]=p;
      runAny[rh]=p;
      if(p+8<=n){
        longHead[(rolling^(rolling>>>16))&65535]=p;
        rolling=(Math.imul((rolling-Math.imul(raw[p],factor))|0,31)+(raw[p+8]??0))>>>0;
      }
      continue;
    }
    const max=Math.min(258,n-p), floor=Math.max(0,p-32768);
    let best=2,dist=0,frontier=2,found=0;
    if(oldLen>3 && p>=oldDist){
      // A previous match remains valid, one byte shorter, at the next position.
      best=oldLen-1;dist=oldDist;
      while(best<max && raw[p+best]===raw[p+best-dist])best++;
    }
    for(let steps=0;q>=floor && q>=0 && steps<chain;steps++,q=previous[q]){
      const d=p-q;
      if(best===max && d>=dist)break;
      if(raw[q]!==raw[p] || raw[q+1]!==raw[p+1] || raw[q+2]!==raw[p+2])continue;
      if(frontier<max && raw[q+frontier]===raw[p+frontier]){
        let l=d===dist?best:Math.max(3,Math.min(runs[p],runs[q]));
        while(l<max && raw[q+l]===raw[p+l])l++;
        if(l>frontier){
          if(found===0){nearLen[p]=l;nearDist[p]=d;}
          else {const slot=Math.min(1,found-1);midLen[slot][p]=l;midDist[slot][p]=d;}
          found++;frontier=l;
          if(l>best || (l===best && d<dist)){best=l;dist=d;}
        }
      }
      if(frontier===max)break;
      // Within the current constant run, all older starts have the same
      // match end and a greater distance than its nearest start. Skip them.
      if(q>=runStart && runs[p]>=3)q=runStart;
    }
    // A second index distinguishes the ends of long constant runs. Otherwise
    // hundreds of identical three-byte hashes can hide a matching earlier row.
    if(runs[p]>=3){
      const base=(hash^Math.imul(runs[p],40503))&65535,any=runAny[base];runAny[base]=p;
      if(any>=floor && any>=0 && runs[any]===runs[p] && raw[any]===raw[p] && runs[p]>best){best=runs[p];dist=p-any;}
      // A longer match must also agree on the first byte after the run.
      const rh=(base^(runs[p]<258?Math.imul(raw[p+runs[p]]??0,167):0))&65535;
      let q=runHead[rh];runPrevious[p]=q;runHead[rh]=p;
      for(let steps=0;q>=floor && q>=0 && steps<chain;steps++,q=runPrevious[q]){
        const d=p-q;
        if(best===max && d>=dist)break;
        if(runs[q]!==runs[p] || raw[q]!==raw[p] || raw[q+Math.min(best,max-1)]!==raw[p+Math.min(best,max-1)])continue;
        let l=runs[p];
        while(l<max && raw[q+l]===raw[p+l])l++;
        if(l>best || (l===best && d<dist)){best=l;dist=d;}
      }
    }
    if(p+8<=n){
      const key=(rolling^(rolling>>>16))&65535,q=longHead[key];longHead[key]=p;
      if(q>=floor && q>=0 && (best<max || p-q<dist)){
        let l=p-q===dist?best:Math.min(runs[p],runs[q]);
        while(l<max && raw[p+l]===raw[q+l])l++;
        // The hash is only an index, so verify the skipped prefix as well.
        if(l>=8){
          let valid=true;for(let j=0;j<Math.min(8,l);j++)if(raw[p+j]!==raw[q+j]){valid=false;break;}
          if(valid){
            if(l>best || (l===best && p-q<dist)){best=l;dist=p-q;}
            else if(p-q<dist && l>midLen[1][p]){midLen[1][p]=l;midDist[1][p]=p-q;}
          }
        }
      }
      rolling=(Math.imul((rolling-Math.imul(raw[p],factor))|0,31)+(raw[p+8]??0))>>>0;
    }
    if(best>=3){longest[p]=best;distances[p]=dist;}
    if(nearDist[p]===dist)nearLen[p]=0;
    for(let k=0;k<2;k++)if(midDist[k][p]===dist)midLen[k][p]=0;
    oldLen=best;oldDist=dist;
  }
  return {longest,distances,nearLen,nearDist,midLen,midDist};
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
  const v=new Uint16Array(raw.length),d=new Uint16Array(raw.length);let count=0;
  for(let p=0;p<raw.length;){
    const l=m.longest[p];
    if(l>=3 && !(p+1<raw.length && m.longest[p+1]>l+1)){v[count]=l;d[count++]=m.distances[p];p+=l;}
    else v[count++]=raw[p++];
  }
  return {v,d,count};
}
const parseLengths=lengthBase;
function optimal(raw,m,ll,dd) {
  const n=raw.length, cost=new Int32Array(n+1), choice=new Uint16Array(n), distance=new Uint16Array(n);
  const lc=new Uint8Array(259),dc=new Uint8Array(32769);
  for(let l=3;l<=258;l++)lc[l]=(ll[lenSymbol[l]]||15)+lenExtra[l];
  for(let d=1;d<=32768;d++)dc[d]=(dd[distSymbol[d]]||15)+distExtra[d];
  for(let p=n-1;p>=0;p--){
    let best=cost[p+1]+(ll[raw[p]]||15), length=1, dist=0;
    if(m.longest[p]>=3){
    for(let which=0;which<4;which++){
      const max=which===0?m.longest[p]:which===1?m.nearLen[p]:m.midLen[which-2][p];
      if(max<3)continue;
      const d=which===0?m.distances[p]:which===1?m.nearDist[p]:m.midDist[which-2][p], db=dc[d];
      for(let k=0;k<parseLengths.length;k++){
        const l=parseLengths[k];if(l>max)break;
        const c=lc[l]+db+cost[p+l];
        if(c<best){best=c;length=l;dist=d;}
      }
      const c=lc[max]+db+cost[p+max];
      if(c<best){best=c;length=max;dist=d;}
    }
    }
    cost[p]=best;choice[p]=length;distance[p]=dist;
  }
  const v=new Uint16Array(n),d=new Uint16Array(n);let count=0;
  for(let p=0;p<n;){const l=choice[p];v[count]=l===1?raw[p]:l;d[count++]=distance[p];p+=l;}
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
  const step=Math.max(512,Math.floor(count/192)), boundaries=[0];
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
    const tree=dynamicTree(l,dist), extras=prefixE[b]-prefixE[a];
    fixed+=extras;
    const dynamic=tree.cost+extras;
    const from=positions[boundaries[a]],to=positions[boundaries[b]],bytes=to-from;
    const stored=bytes*8+Math.max(1,Math.ceil(bytes/65535))*40;
    const mode=dynamic<=fixed && dynamic<=stored?2:fixed<=stored?1:0;
    const result={a,b,start:boundaries[a],end:boundaries[b],from,to,mode,cost:Math.min(dynamic,fixed,stored),tree};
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
  return divide(0,boundaries.length-1);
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
function customDeflate(raw) {
  if(raw.length===0)return emitDeflate(raw,{v:[],d:[],count:0},[{mode:1,start:0,end:0}]);
  const m=matchTable(raw);let tokens=greedy(raw,m),previousLL=null,previousDD=null;
  const iterations=raw.length<=1200000?4:raw.length<=2500000?3:2;
  for(let i=0;i<iterations;i++){
    const f=frequencies(tokens);
    const ll=huffman(f.lf),dd=huffman(f.df);
    if(previousLL && ll.every((v,k)=>v===previousLL[k]) && dd.every((v,k)=>v===previousDD[k]))continue;
    tokens=optimal(raw,m,ll,dd);
    previousLL=ll;previousDD=dd;
  }
  const blocks=splitBlocks(tokens);
  return emitDeflate(raw,tokens,blocks);
}
function squeeze(image) {
  const {w,h,rgba} = image;
  let best = null;
  const screens = [];
  function sameSamples(a,b){return a.bpp===b.bpp && a.samples.length===b.samples.length && Buffer.from(a.samples.buffer,a.samples.byteOffset,a.samples.length).equals(Buffer.from(b.samples.buffer,b.samples.byteOffset,b.samples.length));}
  for (const f of forms(rgba)) {
    let local = null;
    const equivalent=screens.find(s=>sameSamples(s.f,f));
    if(equivalent)local={f,raw:equivalent.raw,z:equivalent.z,size:equivalent.z.length+overhead(f)};
    else {
      for (const raw of scanFilters(f,w,h)) {
        const z = deflateSync(raw,{level:6});
        const size = z.length + overhead(f);
        if (!local || size < local.size) local = {f,raw,z,size};
      }
    }
    screens.push(local);
  }
  screens.sort((a,b) => a.size-b.size);
  best = screens[0];
  const refined=[];
  for (const candidate of screens.slice(0,2)) {
    if (candidate.size > screens[0].size*1.015) continue;
    const equivalent=refined.find(s=>sameSamples(s.f,candidate.f));
    const raw = equivalent?equivalent.raw:refine(candidate.f,w,h), z = equivalent?equivalent.z:deflateSync(raw,{level:6});
    refined.push({f:candidate.f,raw,z});
    const size = z.length+overhead(candidate.f);
    if (size < best.size) best = {f:candidate.f,raw,z,size};
  }
  for (const strategy of [constants.Z_DEFAULT_STRATEGY,constants.Z_FILTERED]) {
    const z = deflateSync(best.raw,{level:9,memLevel:9,strategy});
    if (z.length < best.z.length) best.z = z;
  }
  const custom=customDeflate(best.raw);
  if(custom.length<best.z.length)best.z=custom;
  return png(w,h,best.f,best.z);
}
const input = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const output = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(input).sort()) {
  const image = decode(readFileSync(join(input, id, 'image.png')));
  const result = squeeze(image);
  mkdirSync(join(output, id), { recursive: true });
  writeFileSync(join(output, id, 'image.png'), result);
}
