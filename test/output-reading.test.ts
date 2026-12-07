import {test,expect} from "bun:test";
import {mkdtemp,rm,writeFile,symlink,mkdir} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {BackgroundTasks} from "../src/index";

const finished=(directory:string,id:string)=>writeFile(join(directory,id+".json"),JSON.stringify({id,command:"printf x",cwd:directory,name:"x",status:"completed",exitCode:0,createdAt:"",updatedAt:""}));

test("a missing log is not an empty result",async()=>{
 const directory=await mkdtemp(join(tmpdir(),"background-missing-log-"));const id="a".repeat(64);
 await finished(directory,id);const service=new BackgroundTasks(directory);
 try{await expect(service.output(id)).rejects.toThrow("output");}
 finally{await service.close();await rm(directory,{recursive:true,force:true});}
});

test("output never follows a replaced log or ancestor symlink",async()=>{
 const root=await mkdtemp(join(tmpdir(),"background-symlink-log-"));const id="b".repeat(64);
 const real=join(root,"real"),secret=join(root,"secret.txt");await mkdir(real);await writeFile(secret,"credential");
 await finished(real,id);
 try{
  await symlink(secret,join(real,id+".log"));
  const service=new BackgroundTasks(real);
  await expect(service.output(id)).rejects.toThrow();await service.close();
  await rm(join(real,id+".log"));await writeFile(join(real,id+".log"),"visible");
  const linked=join(root,"linked");await symlink(real,linked);
  const throughLink=new BackgroundTasks(linked);
  await expect(throughLink.output(id)).rejects.toThrow();await throughLink.close();
  await rm(join(real,id+".log"));await mkdir(join(real,id+".log"));
  const directoryLog=new BackgroundTasks(real);
  await expect(directoryLog.output(id)).rejects.toThrow("regular file");await directoryLog.close();
 }finally{await rm(root,{recursive:true,force:true});}
});

test("byte windows end on UTF-8 boundaries so pages concatenate to the original text",async()=>{
 const directory=await mkdtemp(join(tmpdir(),"background-utf8-log-"));const id="c".repeat(64);
 await finished(directory,id);await writeFile(join(directory,id+".log"),"ab中文c");
 const service=new BackgroundTasks(directory);
 try{
  // "中" spans bytes 2..4; a 4-byte window must stop before it instead of splitting it.
  expect(await service.output(id,0,4)).toEqual({text:"ab",nextOffset:2});
  let offset=0,text="";
  for(;;){const page=await service.output(id,offset,4);if(!page.text)break;text+=page.text;offset=page.nextOffset;}
  expect(text).toBe("ab中文c");expect(text).not.toContain("�");
  // A window narrower than one character still makes progress.
  expect((await service.output(id,2,1)).nextOffset).toBe(3);
 }finally{await service.close();await rm(directory,{recursive:true,force:true});}
});
