import {spawn, type ChildProcessWithoutNullStreams} from "node:child_process";
import {mkdirSync, readFileSync, readdirSync, writeFileSync, renameSync} from "node:fs";
import {open} from "node:fs/promises";
import {constants} from "node:fs";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {createHash} from "node:crypto";
export {waitForBackgroundTasks} from "./wait-all.js";

export type BackgroundTask = {
 id:string; command:string; cwd:string; name:string;
 status:"starting"|"running"|"stopping"|"completed"|"failed"|"stopped"|"unknown";
 createdAt:string; updatedAt:string; exitCode?:number|null; error?:string;
};
type Owned = {child:ChildProcessWithoutNullStreams; done:Promise<void>};
/** Host-only execution policy. Never persisted and never part of request identity:
 * records keep the requested command so hosts need not parse a wrapper back out. */
export type HostLaunch = {
 /** Complete argv; defaults to ["/bin/sh","-c",command]. */
 argv?:string[];
 /** Exact environment for the command. Sent over the supervisor pipe, never argv. */
 env?:Record<string,string>;
 /** Command umask; the supervisor itself keeps 0o077 for private logs. */
 umask?:number;
};
function validLaunch(launch:HostLaunch){
 if(launch.argv!==undefined&&(!Array.isArray(launch.argv)||!launch.argv.length||launch.argv.some(value=>typeof value!=="string"||value.includes("\0"))))return false;
 if(launch.env!==undefined&&(typeof launch.env!=="object"||Object.entries(launch.env).some(([key,value])=>!/^[^=\0]+$/.test(key)||typeof value!=="string"||value.includes("\0"))))return false;
 return launch.umask===undefined||Number.isInteger(launch.umask)&&launch.umask>=0&&launch.umask<=0o777;
}
export class BackgroundTasks {
 private records = new Map<string,BackgroundTask>();
 private owned = new Map<string,Owned>();
 private listeners = new Set<()=>void>();
 private closed=false;
 readonly directory:string;
 constructor(directory:string, private python="python3") {
  if(process.platform!=="linux")throw new Error("Background task supervision currently requires Linux");
  this.directory=resolve(directory);mkdirSync(this.directory,{recursive:true,mode:0o700});
  for(const file of readdirSync(this.directory).filter(value=>/^[a-f0-9]{64}\.json$/.test(value))){
   const task=JSON.parse(readFileSync(join(this.directory,file),"utf8")) as BackgroundTask;
   if(task.id+".json"!==file)throw new Error("Invalid background task identity");
   this.records.set(task.id,task);
   // Persisted PIDs are never used for control after restart: ownership is unknown.
   if(["starting","running","stopping"].includes(task.status))this.update(task,{status:"unknown",error:"Host restarted; command is not replayed and process ownership cannot be confirmed"});
  }
 }
 subscribe(listener:()=>void){this.listeners.add(listener);return ()=>{this.listeners.delete(listener);};}
 list(){return [...this.records.values()].map(task=>({...task}));}
 get(id:string){const task=this.records.get(id);if(!task)throw new Error("Background task not found");return {...task};}
 get active(){return this.owned.size>0;}
 private update(task:BackgroundTask, changes:Partial<BackgroundTask>={}){
  Object.assign(task,changes,{updatedAt:new Date().toISOString()});
  const path=join(this.directory,task.id+".json");
  writeFileSync(path+".pending",JSON.stringify(task),{mode:0o600});renameSync(path+".pending",path);
  for(const listener of this.listeners){try{listener();}catch{/* Observers cannot break process cleanup. */}}
 }
 start(input:{requestId:string;command:string;cwd:string;name?:string},launch:HostLaunch={}){
  if(this.closed)throw new Error("Background task service is closed");
  if(!input.requestId || !input.command.trim())throw new Error("requestId and command are required");
  if(!validLaunch(launch))throw new Error("Invalid host launch");
  const id=createHash("sha256").update(input.requestId).digest("hex");
  const cwd=resolve(input.cwd),name=input.name||input.command.slice(0,100);
  const existing=this.records.get(id);
  if(existing){if(existing.command!==input.command||existing.cwd!==cwd||existing.name!==name)throw new Error("Request identity conflicts with earlier command");return {...existing};}
  const task:BackgroundTask={id,command:input.command,cwd,name,status:"starting",createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
  this.records.set(id,task);this.update(task);
  const child=spawn(this.python,[fileURLToPath(new URL("./process-supervisor.py",import.meta.url))],{stdio:"pipe"});
  let finish!:()=>void;const done=new Promise<void>(resolve=>{finish=resolve;});
  this.owned.set(id,{child,done});
  let buffer="",diagnostic="",settled=false;
  child.stdout.on("data",chunk=>{
   buffer+=chunk.toString();
   for(let position;(position=buffer.indexOf("\n"))>=0;){
    const line=buffer.slice(0,position);buffer=buffer.slice(position+1);
    try{const event=JSON.parse(line);
     if(event.event==="started"&&task.status==="starting")this.update(task,{status:"running"});
     if(event.event==="settled"){settled=true;this.update(task,{status:event.status,exitCode:event.exitCode});}
    }catch{diagnostic="Invalid supervisor response";child.stdin.end();}
   }
  });
  child.stderr.on("data",chunk=>{diagnostic=(diagnostic+chunk.toString()).slice(-4000);});
  child.stdin.on("error",()=>{/* close/error below owns final state */});
  child.on("error",error=>{diagnostic=error.message;});
  child.on("close",()=>{
   try{if(!settled)this.update(task,{status:"unknown",error:diagnostic||"Supervisor exited without confirming cleanup"});}
   finally{this.owned.delete(id);finish();for(const listener of this.listeners){try{listener();}catch{}}}
  });
  child.stdin.write(JSON.stringify({argv:launch.argv??["/bin/sh","-c",task.command],...(launch.env?{env:launch.env}:{}),...(launch.umask!==undefined?{umask:launch.umask}:{}),cwd,log:join(this.directory,id+".log")})+"\n");
  return {...task};
 }
 async output(id:string,offset=0,limit=32768){
  const task=this.get(id);
  if(!Number.isSafeInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>65536)throw new Error("Invalid output bounds");
  let file;
  try{file=await openLog(this.directory,id+".log");}catch(error){
   // Only a task that has not started yet may lack its log. Elsewhere a missing
   // log is lost evidence, not an empty result a caller could treat as complete.
   if((error as NodeJS.ErrnoException).code==="ENOENT"&&task.status==="starting")return {text:"",nextOffset:offset};
   if((error as NodeJS.ErrnoException).code==="ENOENT")throw new Error("Background output is unavailable");
   throw error;
  }
  try{
   const stat=await file.stat();if(!stat.isFile())throw new Error("Background output is not a regular file");
   const buffer=Buffer.alloc(limit);const {bytesRead}=await file.read(buffer,0,limit,offset);
   const end=utf8Boundary(buffer,bytesRead);
   return {text:buffer.subarray(0,end).toString("utf8"),nextOffset:offset+end};
  }finally{await file.close();}
 }
 async wait(id:string,timeoutMs:number,signal?:AbortSignal){
  this.get(id);
  if(!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>600000)throw new Error("timeoutMs must be 1..600000");
  signal?.throwIfAborted();
  const owner=this.owned.get(id);if(!owner)return this.get(id);
  await new Promise<void>((resolve,reject)=>{
   const finish=()=>{clearTimeout(timer);signal?.removeEventListener("abort",abort);resolve();};
   const abort=()=>{clearTimeout(timer);signal?.removeEventListener("abort",abort);reject(signal?.reason);};
   const timer=setTimeout(finish,timeoutMs);signal?.addEventListener("abort",abort,{once:true});void owner.done.then(finish);
  });
  return this.get(id);
 }
 async stop(id:string){
  const task=this.records.get(id);if(!task)throw new Error("Background task not found");
  const owner=this.owned.get(id);
  if(!owner){if(task.status==="unknown")throw new Error("Cannot stop a process without verified ownership");return {...task};}
  this.update(task,{status:"stopping"});owner.child.stdin.end();await owner.done;return this.get(id);
 }
 async close(){this.closed=true;await Promise.all([...this.owned.keys()].map(id=>this.stop(id)));}
}

// Independent byte windows used to split multi-byte characters into U+FFFD.
// Stop before a trailing incomplete sequence; a window too narrow for one
// character still returns its bytes so paging always makes progress.
function utf8Boundary(buffer:Buffer,length:number){
 let lead=length-1;
 while(lead>=0&&(buffer[lead]!&0xc0)===0x80)lead--;
 if(lead<0)return length;
 const byte=buffer[lead]!;
 const width=byte>=0xf0?4:byte>=0xe0?3:byte>=0xc0?2:1;
 const end=length-lead<width?lead:length;
 return end>0?end:length;
}

// Open from an anchored root descriptor with O_NOFOLLOW on every component:
// a swapped log or ancestor symlink must not redirect reads to other files.
async function openLog(directory:string,name:string){
 let parent=await open("/",constants.O_RDONLY|constants.O_DIRECTORY);
 try{
  for(const component of resolve(directory).split("/").filter(Boolean)){
   const next=await open(`/proc/self/fd/${parent.fd}/${component}`,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
   try{await parent.close();}catch(error){await next.close().catch(()=>{});throw error;}
   parent=next;
  }
  return await open(`/proc/self/fd/${parent.fd}/${name}`,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 }finally{await parent.close().catch(()=>{});}
}
