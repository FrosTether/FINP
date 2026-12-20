import {rate,stem,resonance,wav} from './dsp.mjs'
const el = id => document.getElementById(id)
const status = msg => el('status').textContent = msg
const decks = ['a','b']
const files = [null,null]
const demo = decks.map((_,part)=>[0,1].map(side=>{
  const samples=new Float32Array(24*rate)
  for(let i=0;i<samples.length;i++) samples[i]=stem(i/rate,side,part)
  return samples
}))
const buttons = [...document.querySelectorAll('.tones button')]
let ctx, source, start, length, audio, offset=0, mode='cycle', shareFile, peaks
const clock = t => Math.floor(t/60)+':'+String(Math.floor(t%60)).padStart(2,'0')
const canvas = document.querySelector('canvas')
const pen = canvas.getContext('2d')
function draw(){
  el('time').textContent = clock(offset)+' / '+clock(length)
  el('seek').value = offset
  const w=canvas.width,h=canvas.height
  pen.clearRect(0,0,w,h)
  for(let c=0;c<2;c++){
    pen.fillStyle=c?'#d4a2ff':'#81f5cd'
    const step=w/peaks[c].length
    peaks[c].forEach((v,i)=>{
      pen.globalAlpha=i*step<w*offset/length?0.36:1
      const height=Math.max(2,v*h*.7)
      pen.fillRect(i*step,h*(.25+.5*c)-height/2,step*.65,height)
    })
  }
  pen.globalAlpha=1
  pen.fillStyle='white'
  pen.fillRect(offset/length*w,0,2,h)
}
function resize(){
  canvas.width=canvas.clientWidth*2
  canvas.height=canvas.clientHeight*2
  draw()
}
function stop(){
  if(source){
    offset=Math.min(length,ctx.currentTime-start)
    source.onended=null
    source.stop(); source.disconnect(); source=null
  }
  el('play').textContent='▶ Play'
}
function tick(active){
  if(source!==active)return
  offset=Math.min(length,ctx.currentTime-start)
  draw()
  requestAnimationFrame(()=>tick(active))
}
function play(){
  if(offset>=length)offset=0
  source=ctx.createBufferSource()
  source.buffer=audio
  source.connect(ctx.destination)
  start=ctx.currentTime-offset
  source.onended=()=>{stop();offset=0;draw()}
  source.start(0,offset)
  el('play').textContent='Ⅱ Pause'
  const active=source
  requestAnimationFrame(()=>tick(active))
}
function preview(){
  if(!ctx)ctx=new AudioContext()
  ctx.resume().catch(()=>status('Audio could not start. Check browser permissions.'))
  if(source) stop()
  else play()
}
el('play').onclick=preview
el('seek').oninput=()=>{
  const resume=!!source
  stop();offset=Number(el('seek').value);draw()
  if(resume && offset<length)play()
}
function mix(){
  const f=Number(el('blend').value)/100
  el('mix').textContent='A '+(100-el('blend').value)+'% · B '+el('blend').value+'%'
  el('amount').textContent=mode==='off'?'Off':el('tone').value+'% · '+(mode==='cycle'?'Cycle':mode+' Hz')
  buttons.forEach(b=>b.setAttribute('aria-pressed',String(b.textContent.toLowerCase()===mode)))
  el('tone').disabled=mode==='off'
  const running=!!source
  stop()
  shareFile=null
  const n=Math.max(...files.map((x,i)=>(i?f:1-f)===0?0:(x?.length??24*rate)))
  length=n/rate
  offset=Math.min(offset,length)
  el('seek').max=length
  audio=new AudioBuffer({length:n,numberOfChannels:2,sampleRate:rate})
  const strength=Number(el('tone').value)*.0009
  peaks=[new Float32Array(160),new Float32Array(160)]
  const channels=files.map((x,i)=>x?[x.getChannelData(0),x.getChannelData(x.numberOfChannels>1?1:0)]:demo[i])
  for(let c=0;c<2;c++){
    const out=audio.getChannelData(c)
    for(let i=0;i<n;i++){
      const t=i/rate
      const a=channels[0][c][i]??0
      const b=channels[1][c][i]??0
      const value=.9*((1-f)*a+f*b)+strength*resonance(t,mode)
      out[i]=Math.min(1,i/441,(n-i-1)/441)*value
      const k=Math.floor(i*160/n)
      peaks[c][k]=Math.max(peaks[c][k],Math.abs(out[i]))
    }
  }
  draw()
  if(running)play()
}
for(const b of buttons)b.onclick=()=>{mode=b.textContent.toLowerCase();mix()}
for(const id of ['blend','tone']) el(id).onchange=mix
function reset(){
  stop();offset=0
  files.fill(null)
  el('an').textContent='Glass keys';el('bn').textContent='Sub bass'
  el('blend').value=50;el('tone').value=20;mode='cycle'
  document.querySelector('h1').textContent='Frost is Not Pare'
  el('desc').textContent='Original demo · Glass keys and sub bass · 80 BPM'
  mix()
}
el('reset').onclick=()=>{reset();status('Demo restored.')}
decks.forEach((id,index)=>el(id).onchange=async()=>{
  const file=el(id).files[0]
  if(!file)return
  el(id).value=''
  if(file.size>64000000)return status('Choose a file smaller than 64 MB.')
  stop()
  status('Reading audio locally…')
  const controls=[...document.querySelectorAll('button,input')]
  controls.forEach(c=>c.disabled=true)
  try{
    const decoder=new OfflineAudioContext(2,1,rate)
    const decoded=await decoder.decodeAudioData(await file.arrayBuffer())
    if(decoded.duration>300||decoded.numberOfChannels>2)return status('Use mono or stereo audio up to 5 minutes.')
    files[index]=decoded
    el(id+'n').textContent=file.name
    document.querySelector('h1').textContent='My mix'
    el('desc').textContent='Local audio · Tracks start together'
    offset=0
    mix()
    status('Track ready. Adjust the blend or switch the tone off.')
  }catch{status('Could not read this file. Try a WAV or MP3.')}
  finally{controls.forEach(c=>c.disabled=false);el('tone').disabled=mode==='off'}
})
function render(){
  shareFile??=new File([wav([audio.getChannelData(0),audio.getChannelData(1)])],
    files.some(Boolean)?'TrackSend-mix.wav':'Frost-is-Not-Pare.wav',{type:'audio/wav'})
  return shareFile
}
function save(){
  const file=render()
  const link=document.createElement('a')
  link.href=URL.createObjectURL(file);link.download=file.name;link.click()
  setTimeout(()=>URL.revokeObjectURL(link.href),30000)
  status('WAV prepared. Check your downloads.')
}
el('save').onclick=save
el('share').onclick=async()=>{
  const data={files:[render()]}
  if(!navigator.canShare?.(data)){
    save();status('File sharing is unavailable here. Attach the downloaded WAV in your messaging app.');return
  }
  try{await navigator.share(data);status('Shared.')}
  catch(e){status(e.name==='AbortError'?'Sharing canceled.':'Use Save WAV and attach the file manually.')}
}
reset();resize()
window.addEventListener('resize',resize)
