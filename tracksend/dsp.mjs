// EchoReso sequence from FINP. Four seconds on and 400 ms between notes.
export const tones = [396, 528, 639]
export const rate = 44100
const tau = Math.PI * 2

export function resonance(t, mode) {
  if (mode === 'off') return 0
  const cycle = mode === 'cycle'
  const f = cycle ? tones[Math.floor(t/4.4) % 3] : Number(mode)
  const phase = cycle ? t % 4.4 : t
  const env = Math.min(1, phase*10, cycle ? Math.max(0, (4-phase)*10) : 1)
  return env * Math.sin(tau*f*phase)
}

// Two original, synchronized 24-second stems at 80 BPM.
export function stem(t, side, part) {
  const note = [48,55,63,67,58,65,62,55,51,58,67,70,65,63,60,55][Math.floor(t/.75)%16]
  const f = 440 * 2**((note-69)/12)
  const x = t % .75
  const pluck = Math.sin(tau*f*x) + .28*Math.sin(tau*2.003*f*x)
  const beat = Math.floor(t/.75)
  if (!part) return .38*pluck*Math.min(1,x*120)*Math.exp(-5*x)*(side===beat%2 ? 1 : .68)
  const bass = [48,46,51,43][Math.floor(t/3)%4]
  const y = t%3
  const root = 220 * 2**((bass-69)/12)
  const chord = Math.sin(tau*root*y)+.48*Math.sin(tau*root*(1.5+side*.003)*y)
  return .24*chord*Math.min(1,y*3,(3-y)*2)+.16*Math.sin(tau*(48*x+2*(1-Math.exp(-32*x))))*Math.exp(-14*x)
}

export function wav(channels, hz = rate) {
  const size = channels[0].length * 4
  const v = new DataView(new ArrayBuffer(44 + size))
  const tag = (offset, s) => [...s].forEach((c,i)=>v.setUint8(offset+i,c.charCodeAt(0)))
  const u32 = (offset,n) => v.setUint32(offset,n,true)
  const u16 = (offset,n) => v.setUint16(offset,n,true)
  tag(0,'RIFF'); u32(4,size+36); tag(8,'WAVE'); tag(12,'fmt '); u32(16,16)
  u16(20,1); u16(22,2); u32(24,hz); u32(28,hz*4); u16(32,4); u16(34,16)
  tag(36,'data'); u32(40,size)
  for(let i=0;i<size/4;i++) for(let c=0;c<2;c++) {
    const sample = Math.max(-1,Math.min(1,channels[c][i]))
    v.setInt16(44+i*4+c*2,Math.round(sample*(sample<0?32768:32767)),true)
  }
  return v.buffer
}
