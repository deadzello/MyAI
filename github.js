/* GitHub integration: token exists only in this page's JS memory. */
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
  const setReady=value=>{ $("gh-read").disabled=!value;$("gh-publish").disabled=!value; };
  $("gh-connect")?.addEventListener("click",async()=>{
    const candidate=$("gh-token").value.trim();
    if(!candidate){status("gh-status","Вставь Fine-grained token.","error");return;}
    token=candidate;
    try{
      const r=await api("/repos/"+repo());
      status("gh-status","Подключено: "+r.full_name+" · базовая ветка "+r.default_branch+". Токен хранится только в памяти вкладки.","success");
      if(!$("gh-base").value.trim())$("gh-base").value=r.default_branch;
      setReady(true);
    }catch(e){token="";setReady(false);status("gh-status",e.message,"error");}
  });
  $("gh-disconnect")?.addEventListener("click",()=>{token="";$("gh-token").value="";setReady(false);status("gh-status","Токен удалён из памяти страницы.");});
  $("gh-read")?.addEventListener("click",async()=>{
    try{
      const path=$("gh-path").value.trim();
      if(!path)throw new Error("Укажи путь к файлу.");
      const data=await api("/repos/"+repo()+"/contents/"+path.split("/").map(encodeURIComponent).join("/")+"?ref="+base());
      if(Array.isArray(data)||data.type!=="file")throw new Error("Указанный путь не является обычным файлом.");
      const bytes=Uint8Array.from(atob(data.content.replace(/\s/g,"")),c=>c.charCodeAt(0));
      loadedFile={path,sha:data.sha};
      $("gh-content").value=new TextDecoder().decode(bytes);
      status("gh-status","Файл загружен: "+path+" · "+data.size+" байт.","success");
    }catch(e){status("gh-status",e.message,"error");}
  });
  $("gh-publish")?.addEventListener("click",async()=>{
    const button=$("gh-publish");button.disabled=true;
    try{
      if(!loadedFile)throw new Error("Сначала загрузи существующий файл из GitHub.");
      if(!confirm("Создать отдельную ветку и Pull Request с текущим содержимым файла?"))return;
      const repoName=$("gh-repo").value.trim();
      const baseName=$("gh-base").value.trim();
      const baseRef=await api("/repos/"+repo()+"/git/ref/heads/"+encodeURIComponent(baseName));
      const branch="myai/update-"+Date.now();
      await api("/repos/"+repo()+"/git/refs",{method:"POST",body:JSON.stringify({ref:"refs/heads/"+branch,sha:baseRef.object.sha})});
      const encoded=btoa(String.fromCharCode(...new TextEncoder().encode($("gh-content").value)));
      await api("/repos/"+repo()+"/contents/"+loadedFile.path.split("/").map(encodeURIComponent).join("/"),{method:"PUT",body:JSON.stringify({
        message:"Update "+loadedFile.path,content:encoded,branch,sha:loadedFile.sha
      })});
      const pr=await api("/repos/"+repo()+"/pulls",{method:"POST",body:JSON.stringify({
        title:$("gh-pr-title").value.trim()||("Update "+loadedFile.path),
        body:"Изменение подготовлено через MyAI. Проверьте diff и результаты CI перед слиянием.",
        head:branch,base:baseName
      })});
      status("gh-pr-status","Pull Request создан: #"+pr.number+" · "+pr.html_url,"success");
    }catch(e){status("gh-pr-status",e.message,"error");}
    finally{button.disabled=!ready();}
  });
  window.addEventListener("pagehide",()=>{token="";});
})();