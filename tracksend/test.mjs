import assert from 'node:assert/strict'
import {resonance, wav, rate} from './dsp.mjs'
for(const [i,f] of [396,528,639].entries()){
  assert.ok(Math.abs(resonance(i*4.4+.21,'cycle')-resonance(.21,String(f)))<1e-9)
  assert.equal(Math.abs(resonance(i*4.4+4.2,'cycle')),0)
}
assert.equal(resonance(.2,'off'),0)
const view=new DataView(wav([[1,-1],[.5,0]]))
assert.equal(view.byteLength,52)
assert.equal(view.getUint32(24,true),rate)
assert.equal(view.getInt16(44,true),32767)
assert.equal(view.getInt16(46,true),16384)
assert.equal(view.getInt16(48,true),-32768)
console.log('Tone cycle and WAV tests passed')
