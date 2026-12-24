/* GitHub integration: the token is kept only in page memory. */
(()=>{
  let token="",loadedFile=null;
  const $=id=>document.getElementById(id);
  const status=(id,msg,state="")=>{const el=$(id);if(el){el.textContent=msg;el.dataset.state=state;}};
  const api=async(path,options={})=>{
    const response=await fetch("https://api.github.com"+path,{...options,headers:{
      "Accept":"application/vnd.github+json","Authorization":"Bearer "+token,
      "X-GitHub-Api-Version":"2022-11-28","Content-Type":"application/json",...(options.headers||{})
    }});
    const data=await response.json().catch(()=>({}));
    if(!response.ok)throw new Error(data.message||("GitHub API: "+response.status));
    return data;
  };
  const repo=()=>encodeURIComponent($("gh-repo").value.trim()).replace("%2F","/");
  const base=()=>encodeURIComponent($("gh-base").value.trim());
  const ready=()=>!!token;
  const setReady=value=>{$("gh-read").disabled=!value;$("gh-publish").disabled=!value;};
  const encodeBase64=value=>{
    const bytes=new TextEncoder().encode(value);
    let binary="";
    for(let i=0;i<bytes.length;i+=0x8000)
      binary+=String.fromCharCode(...bytes.subarray(i,Math.min(i+0x8000,bytes.length)));
    return btoa(binary);
  };
  $("gh-connect")?.addEventListener("click",async()=>{
    const candidate=$("gh-token").value.trim();
    $("gh-token").value="";
    if(!candidate){status("gh-status","Вставь Fine-grained token.","error");return;}
    token=candidate;
    try{
      const r=await api("/repos/"+repo());
      status("gh-status","Подключено: "+r.full_name+" · базовая ветка "+r.default_branch+". Токен хранится только в памяти вкладки.","success");
      if(!$("gh-base").value.trim())$("gh-base").value=r.default_branch;
      setReady(true);
    }catch(e){token="";setReady(false);status("gh-status",e.message,"error");}
  });
  $("gh-disconnect")?.addEventListener("click",()=>{
    token="";$("gh-token").value="";loadedFile=null;setReady(false);
    status("gh-status","Токен удалён из памяти страницы.");
  });
  $("gh-read")?.addEventListener("click",async()=>{
    try{
      const path=$("gh-path").value.trim();
      if(!path||path.startsWith("/")||path.split("/").some(part=>!part||part==="."||part===".."))
        throw new Error("Укажи корректный относительный путь к файлу.");
      const data=await api("/repos/"+repo()+"/contents/"+path.split("/").map(encodeURIComponent).join("/")+"?ref="+base());
      if(Array.isArray(data)||data.type!=="file"||!data.content)throw new Error("Указанный путь не является доступным текстовым файлом.");
      const bytes=Uint8Array.from(atob(data.content.replace(/\s/g,"")),c=>c.charCodeAt(0));
      loadedFile={path,sha:data.sha};
      $("gh-content").value=new TextDecoder("utf-8",{fatal:true}).decode(bytes);
      status("gh-status","Файл загружен: "+path+" · "+data.size+" байт.","success");
    }catch(e){loadedFile=null;status("gh-status",e.message,"error");}
  });
  $("gh-publish")?.addEventListener("click",async()=>{
    const button=$("gh-publish");button.disabled=true;
    let branch="";
    try{
      if(!loadedFile)throw new Error("Сначала загрузи существующий файл из GitHub.");
      if(!confirm("Создать отдельную ветку и Pull Request с текущим содержимым файла?"))return;
      const baseName=$("gh-base").value.trim();
      if(!baseName)throw new Error("Укажи базовую ветку.");
      const baseRef=await api("/repos/"+repo()+"/git/ref/heads/"+encodeURIComponent(baseName));
      branch="myai/update-"+Date.now();
      await api("/repos/"+repo()+"/git/refs",{method:"POST",body:JSON.stringify({ref:"refs/heads/"+branch,sha:baseRef.object.sha})});
      await api("/repos/"+repo()+"/contents/"+loadedFile.path.split("/").map(encodeURIComponent).join("/"),{method:"PUT",body:JSON.stringify({
        message:"Update "+loadedFile.path,content:encodeBase64($("gh-content").value),branch,sha:loadedFile.sha
      })});
      const pr=await api("/repos/"+repo()+"/pulls",{method:"POST",body:JSON.stringify({
        title:$("gh-pr-title").value.trim()||("Update "+loadedFile.path),
        body:"Изменение подготовлено через MyAI. Проверьте diff и результаты CI перед слиянием.",
        head:branch,base:baseName
      })});
      branch="";
      status("gh-pr-status","Pull Request создан: #"+pr.number+" · "+pr.html_url,"success");
    }catch(e){
      if(branch){try{await api("/repos/"+repo()+"/git/refs/heads/"+encodeURIComponent(branch),{method:"DELETE"});}catch(cleanupError){}}
      status("gh-pr-status",e.message,"error");
    }finally{button.disabled=!ready();}
  });
  // Read-only tools for the Groq agent. The token stays private in this closure.
  const validPath=path=>{
    const value=String(path||"").trim();
    if(value.startsWith("/")||value.split("/").some(part=>part===".."||part==="."))throw new Error("Некорректный путь.");
    return value;
  };
  window.MyAIGitHub={
    isConnected:()=>ready()&&!!$("gh-repo")?.value.trim(),
    async listFiles(path=""){
      if(!ready())throw new Error("GitHub не подключён.");
      const clean=validPath(path);
      const suffix=clean?"/"+clean.split("/").map(encodeURIComponent).join("/"):"";
      const data=await api("/repos/"+repo()+"/contents"+suffix+"?ref="+base());
      if(!Array.isArray(data))throw new Error("Указанный путь не является папкой.");
      return data.slice(0,100).map(item=>({name:item.name,path:item.path,type:item.type,size:item.size||0}));
    },
    async readFile(path){
      if(!ready())throw new Error("GitHub не подключён.");
      const clean=validPath(path);
      if(!clean)throw new Error("Укажи путь к файлу.");
      const data=await api("/repos/"+repo()+"/contents/"+clean.split("/").map(encodeURIComponent).join("/")+"?ref="+base());
      if(Array.isArray(data)||data.type!=="file"||!data.content)throw new Error("Это не текстовый файл.");
      if(data.size>24000)throw new Error("Файл слишком большой для чтения агентом (лимит 24 КБ).");
      const bytes=Uint8Array.from(atob(data.content.replace(/\s/g,"")),c=>c.charCodeAt(0));
      return new TextDecoder("utf-8",{fatal:true}).decode(bytes).slice(0,24000);
    },
    async stageFileUpdate(path,content,title){
      if(!ready())throw new Error("GitHub не подключён.");
      const clean=validPath(path);
      if(!clean)throw new Error("Укажи путь к файлу.");
      const proposed=String(content??"");
      if(!proposed.trim())throw new Error("Агент предложил пустой файл. Черновик не подготовлен.");
      if(proposed.length>100000)throw new Error("Предложенный файл превышает лимит 100 КБ.");
      const data=await api("/repos/"+repo()+"/contents/"+clean.split("/").map(encodeURIComponent).join("/")+"?ref="+base());
      if(Array.isArray(data)||data.type!=="file")throw new Error("Можно подготовить обновление только существующего файла.");
      loadedFile={path:clean,sha:data.sha};
      $("gh-path").value=clean;
      $("gh-content").value=proposed;
      $("gh-pr-title").value=String(title||("MyAI: update "+clean)).slice(0,200);
      $("gh-proposal-preview").textContent=proposed;
      $("gh-proposal-details").hidden=false;
      $("gh-publish").disabled=false;
      document.querySelector('[data-view="github"]')?.click();
      status("gh-status","Агент подготовил черновик: "+clean+". Проверь содержимое и создай PR отдельной кнопкой. Репозиторий пока не изменён.","success");
      status("gh-pr-status","Черновик готов. Для отправки открой раздел GitHub и нажми «Создать ветку и Pull Request».","success");
      return {path:clean,characters:proposed.length,base_branch:$("gh-base").value.trim(),requires_user_confirmation:true,repository_changed:false};
    },
    async searchCode(query){
      if(!ready())throw new Error("GitHub не подключён.");
      const q=String(query||"").trim().slice(0,120);
      if(!q)throw new Error("Пустой поисковый запрос.");
      const data=await api("/search/code?q="+encodeURIComponent(q+" repo:"+$("gh-repo").value.trim())+"&per_page=8");
      return (data.items||[]).map(item=>({path:item.path,url:item.html_url,repository:item.repository?.full_name}));
    }
  };
  window.addEventListener("pagehide",()=>{
    token="";const input=$("gh-token");if(input)input.value="";
  });
})();