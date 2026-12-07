import {test,expect} from "bun:test";
import {mkdtemp,rm,readdir,readFile,stat} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {BackgroundTasks} from "../src/index";

test("host launch runs its argv with an exact environment that is never persisted or placed in argv",async()=>{
 const directory=await mkdtemp(join(tmpdir(),"background-host-launch-"));const service=new BackgroundTasks(directory);
 try{
  const command="printf 'token=%s shell=%s' \"$LAUNCH_SECRET\" \"$0\"; cat /proc/$$/cmdline | tr '\\0' ' '";
  const task=service.start({requestId:"launch",command,cwd:directory},{argv:["/bin/bash","-c",command],env:{PATH:process.env.PATH!,LAUNCH_SECRET:"host-only-value"}});
  // Records and model-facing views keep the requested command, not the launcher.
  expect(task).toMatchObject({command,name:command.slice(0,100)});
  await service.wait(task.id,5000);
  const output=(await service.output(task.id)).text;
  expect(output).toStartWith("token=host-only-value shell=/bin/bash");
  expect(output.split("shell=/bin/bash")[1]).not.toContain("host-only-value");
  for(const file of await readdir(directory))if(file.endsWith(".json"))expect(await readFile(join(directory,file),"utf8")).not.toContain("host-only-value");
  // Replays compare the requested command only; launch details are host policy.
  expect(service.start({requestId:"launch",command,cwd:directory}).id).toBe(task.id);
 }finally{await service.close();await rm(directory,{recursive:true,force:true});}
});

test("host environment replaces the supervisor environment instead of leaking it",async()=>{
 const directory=await mkdtemp(join(tmpdir(),"background-host-env-"));const service=new BackgroundTasks(directory);
 const previous=process.env.SUPERVISOR_ONLY_SECRET;process.env.SUPERVISOR_ONLY_SECRET="must-not-leak";
 try{
  const task=service.start({requestId:"env",command:"printf '%s' \"${SUPERVISOR_ONLY_SECRET:-absent}\"",cwd:directory},{env:{PATH:process.env.PATH!}});
  await service.wait(task.id,5000);
  expect((await service.output(task.id)).text).toBe("absent");
 }finally{if(previous===undefined)delete process.env.SUPERVISOR_ONLY_SECRET;else process.env.SUPERVISOR_ONLY_SECRET=previous;await service.close();await rm(directory,{recursive:true,force:true});}
});

test("host umask applies to the command while the log stays private",async()=>{
 const directory=await mkdtemp(join(tmpdir(),"background-host-umask-"));const service=new BackgroundTasks(directory);
 try{
  const task=service.start({requestId:"umask",command:"umask; touch shared.txt",cwd:directory},{umask:0o002});
  await service.wait(task.id,5000);
  expect((await service.output(task.id)).text.trim()).toBe("0002");
  expect((await stat(join(directory,"shared.txt"))).mode&0o777).toBe(0o664);
  expect((await stat(join(directory,task.id+".log"))).mode&0o777).toBe(0o600);
 }finally{await service.close();await rm(directory,{recursive:true,force:true});}
});

test("invalid host launch is rejected before any record is written",async()=>{
 const directory=await mkdtemp(join(tmpdir(),"background-host-invalid-"));const service=new BackgroundTasks(directory);
 try{
  expect(()=>service.start({requestId:"bad-argv",command:"true",cwd:directory},{argv:[]})).toThrow("launch");
  expect(()=>service.start({requestId:"bad-env",command:"true",cwd:directory},{env:{"A=B":"x"}})).toThrow("launch");
  expect(()=>service.start({requestId:"bad-umask",command:"true",cwd:directory},{umask:0o1000})).toThrow("launch");
  expect(service.list()).toEqual([]);
 }finally{await service.close();await rm(directory,{recursive:true,force:true});}
});
