const initialTasks = [];
const CONFIG = window.VDA_CONFIG || {};
let tasks = loadTasks();
let messages = loadMessages();
let supabase = null;
let currentSession = null;
let lastSubmittedTask = "";
let lastApprovalToken = "";
let projects = [];
let activeProjectId = "";
let activeConversationId = null;
const $ = selector => document.querySelector(selector);

/* Local inference: prefer WebGPU, fall back to CPU/WASM when no adapter exists. */
let localAIEngine = null;
let localAIReady = false;
let localAIImport = null;
let localCPUImport = null;
let localAIGenerating = false;
let localAIWasStopped = false;
let localAIBackend = "";

/* Optional cloud model: key is memory-only and never persisted. */
let groqAIKey = "";
let geminiAIKey = "";
const GROQ_MODEL_ID = "openai/gpt-oss-120b";
const GEMINI_MODEL_ID = "gemini-3.8-flash";
const LOCAL_GPU_MODEL = "Qwen2-0.5B-Instruct-q4f16_1-MLC";
const LOCAL_CPU_MODEL = "onnx-community/Qwen2.5-0.5B-Instruct";
function setLocalAIStatus(message, state="idle"){
  const status=$("#local-ai-status"), indicator=$("#local-ai-indicator");
  if(status) status.textContent=message;
  if(indicator){indicator.dataset.state=state;indicator.textContent=state==="ready"?"●":state==="loading"?"◌":"●";}
}
function updateModelProgress(report){
  const bar=$("#local-ai-progress-bar");
  const pct=Math.max(0,Math.min(100,Math.round((report.progress||0)*100)));
  if(bar&&Number.isFinite(pct))bar.style.width=pct+"%";
  setLocalAIStatus(report.text||("Загрузка модели: "+pct+"%"),"loading");
}
async function checkLocalAICompatibility(){
  if(!window.isSecureContext)return {ok:false,reason:"Для ускоренного режима нужен защищённый адрес HTTPS."};
  if(!navigator.gpu)return {ok:false,reason:"WebGPU недоступен. Можно попробовать запуск на процессоре."};
  let adapter;
  try{adapter=await navigator.gpu.requestAdapter();}
  catch(error){return {ok:false,reason:"Не удалось получить графический адаптер: "+error.message};}
  if(!adapter)return {ok:false,reason:"Браузер не нашёл совместимый графический адаптер."};
  return {ok:true,adapter,reason:"Обнаружен графический адаптер. Запускаю ускоренный режим."};
}
async function loadCPUFallback(reason){
  setLocalAIStatus(reason+" Переключаюсь на процессор (WASM). Это медленнее, зато не требует совместимой видеокарты.","loading");
  $("#load-local-ai").textContent="Загружаю CPU-модель…";
  localCPUImport=localCPUImport||await import("https://esm.sh/@huggingface/transformers@3.8.1");
  if(typeof localCPUImport.pipeline!=="function")throw new Error("Не удалось загрузить CPU-движок Transformers.js.");
  const pipeline=localCPUImport.pipeline;
  localAIEngine=await pipeline("text-generation",LOCAL_CPU_MODEL,{
    dtype:"q4",
    progress_callback:updateModelProgress
  });
  localAIBackend="wasm";
  localAIReady=true;
  setLocalAIStatus("Готово · CPU/WASM · ответы могут быть медленнее","ready");
  $("#load-local-ai").textContent="ИИ запущен · CPU";
  $("#load-local-ai").disabled=true;
  return localAIEngine;
}
async function loadLocalAI(){
  const button=$("#load-local-ai"), progress=$("#local-ai-progress"), bar=$("#local-ai-progress-bar");
  if(localAIEngine)return localAIEngine;
  button.disabled=true;button.textContent="Проверяю устройство…";
  setLocalAIStatus("Проверяю доступность графического ускорения…","loading");
  progress.hidden=false;bar.style.width="0%";
  try{
    const compatibility=await checkLocalAICompatibility();
    if(compatibility.ok){
      try{
        setLocalAIStatus(compatibility.reason,"loading");
        button.textContent="Загружаю GPU-модель…";
        localAIImport=localAIImport||await import("https://esm.sh/@mlc-ai/web-llm");
        const {CreateMLCEngine}=localAIImport;
        if(typeof CreateMLCEngine!=="function")throw new Error("Библиотека WebLLM загрузилась некорректно.");
        localAIEngine=await CreateMLCEngine(LOCAL_GPU_MODEL,{initProgressCallback:updateModelProgress});
        localAIBackend="webgpu";
        localAIReady=true;
        setLocalAIStatus("Локальный ИИ готов · GPU-ускорение","ready");
        button.textContent="ИИ запущен · GPU";button.disabled=true;
        return localAIEngine;
      }catch(gpuError){
        localAIEngine=null;localAIReady=false;
        return await loadCPUFallback("GPU-режим не запустился: "+gpuError.message+".");
      }
    }
    return await loadCPUFallback(compatibility.reason);
  }catch(error){
    localAIEngine=null;localAIReady=false;localAIBackend="";
    button.disabled=false;button.textContent="Повторить запуск";
    setLocalAIStatus("Не удалось запустить локальную модель: "+error.message,"error");
    return null;
  }
}
async function askLocalAI(prompt,onChunk=()=>{}){
  if(!localAIEngine||!localAIReady)throw new Error("Сначала запустите локальную модель.");
  const recent=messages.slice(-9,-2).filter(m=>m.role==="Вы"||m.role==="Vlad Dev AI"||String(m.role).startsWith("Vlad Dev AI")).map(m=>({role:m.role==="Вы"?"user":"assistant",content:m.text}));
  const localModelIdentity=localAIBackend==="webgpu"?LOCAL_GPU_MODEL:LOCAL_CPU_MODEL;
  const system="Ты MyAI, русскоязычный универсальный помощник. ТЕКУЩАЯ МОДЕЛЬ: локальная модель "+localModelIdentity+"; она работает прямо в браузере через "+(localAIBackend==="webgpu"?"WebGPU":"Transformers.js CPU/WASM")+". Если спрашивают о модели, называй именно её. Никогда не называй себя GPT-4, ChatGPT или облачной моделью. Отвечай естественно, точно и по делу. Сначала пойми задачу, затем дай полезный результат. Не выдумывай факты, источники, файлы, команды или выполненные действия. Если не знаешь, прямо скажи. Для сложной задачи разбей работу на понятные шаги. Учитывай контекст диалога и не повторяй уже сказанное. Если пользователь просит сделать действие, честно отделяй то, что реально можешь выполнить в текущем браузере, от того, что только предлагаешь.";
  const chat=[{role:"system",content:system},...recent,{role:"user",content:prompt}];
  if(localAIBackend==="webgpu"){
    const stream=await localAIEngine.chat.completions.create({messages:chat,temperature:0.65,max_tokens:900,stream:true});
    let answer="";
    for await(const chunk of stream){
      const part=chunk.choices?.[0]?.delta?.content||"";
      if(part){answer+=part;onChunk(answer);}
    }
    return answer.trim()||"Модель не вернула текстовый ответ.";
  }
  const result=await localAIEngine(chat,{max_new_tokens:600,do_sample:true,temperature:0.65,repetition_penalty:1.08});
  const generated=result?.[0]?.generated_text;
  let answer="";
  if(Array.isArray(generated)){
    const last=generated[generated.length-1];
    answer=typeof last==="string"?last:(last?.content||last?.text||"");
  }else if(typeof generated==="string"){
    answer=generated;
    if(answer.startsWith(prompt))answer=answer.slice(prompt.length);
  }
  answer=String(answer).trim();
  onChunk(answer);
  return answer||"Модель не вернула текстовый ответ.";
}
async function askCloudAI(prompt){
  if(!groqAIKey&&!geminiAIKey)throw new Error("Подключите хотя бы один бесплатный облачный провайдер.");
  const systemFor=provider=>{const identity=provider==="groq"?"OpenAI GPT-OSS 120B (openai/gpt-oss-120b), провайдер Groq":"Google Gemini 3.8 Flash (gemini-3.8-flash), провайдер Google AI Studio";return "Ты MyAI, русскоязычный универсальный ИИ-помощник. ТЕКУЩАЯ МОДЕЛЬ: "+identity+". Называй только эту модель, если тебя спрашивают, на какой модели ты работаешь. Никогда не утверждай, что ты GPT-4, ChatGPT или другая модель. Не путай разработчика модели и провайдера API. Отвечай естественно, точно и по делу. Для сложных задач рассуждай последовательно, проверяй допущения и разделяй факты и предположения. Не выдумывай источники, результаты поиска, доступ к файлам или выполненные действия. Если информации недостаточно, прямо скажи об этом. Учитывай историю диалога.";};
  const history=messages.slice(-13,-2).filter(m=>m.role==="Вы"||m.role==="Vlad Dev AI"||String(m.role).startsWith("Vlad Dev AI")).map(m=>({
    role:m.role==="Вы"?"user":"assistant",
    content:String(m.text||"").slice(0,12000)
  }));
  const groqRequest=async()=>{
    const githubTools=[
      {type:"function",function:{name:"github_list_files",description:"Показать файлы и папки в выбранном GitHub-репозитории. Используй для изучения структуры проекта.",parameters:{type:"object",properties:{path:{type:"string",description:"Путь к папке, пустая строка для корня"}},required:["path"],additionalProperties:false}}},
      {type:"function",function:{name:"github_read_file",description:"Прочитать текстовый файл из выбранного GitHub-репозитория.",parameters:{type:"object",properties:{path:{type:"string",description:"Относительный путь к файлу"}},required:["path"],additionalProperties:false}}},
      {type:"function",function:{name:"github_search_code",description:"Найти код по текстовому запросу в выбранном GitHub-репозитории.",parameters:{type:"object",properties:{query:{type:"string",description:"Короткий поисковый запрос по коду"}},required:["query"],additionalProperties:false}}},
      {type:"function",function:{name:"github_prepare_file_update",description:"Подготовить черновик обновления существующего файла в подключённом GitHub-репозитории. Используй только когда пользователь явно просит реализовать изменение или исправить код. Передай полный новый текст файла. Это только локальный предпросмотр в интерфейсе: ничего не записывает в GitHub и не создаёт PR.",parameters:{type:"object",properties:{path:{type:"string",description:"Относительный путь существующего файла"},content:{type:"string",description:"Полное новое содержимое файла"},title:{type:"string",description:"Краткий заголовок будущего Pull Request"}},required:["path","content","title"],additionalProperties:false}}}
    ];
    const executeGitHubTool=async(name,args)=>{
      if(!window.MyAIGitHub?.isConnected())return "GitHub не подключён. Подключи репозиторий и Fine-grained token в разделе GitHub.";
      if(name==="github_list_files")return JSON.stringify(await window.MyAIGitHub.listFiles(args.path||""));
      if(name==="github_read_file")return await window.MyAIGitHub.readFile(args.path);
      if(name==="github_search_code")return JSON.stringify(await window.MyAIGitHub.searchCode(args.query));
      if(name==="github_prepare_file_update")return JSON.stringify(await window.MyAIGitHub.stageFileUpdate(args.path,args.content,args.title));
      return "Инструмент не разрешён.";
    };
    const requestMessages=[{role:"system",content:systemFor("groq")+" Если задача связана с GitHub, используй доступные инструменты, чтобы проверить реальные файлы, а не угадывай их содержимое. Сначала изучи структуру, затем читай только нужные файлы. GitHub-инструменты доступны только для репозитория, подключённого пользователем в панели GitHub. Ты можешь только читать и искать. Не заявляй, что изменил файлы, создал коммит или PR. Если пользователь явно просит изменить или исправить код, после изучения нужных файлов можешь вызвать github_prepare_file_update и передать полный текст изменённого файла. Это только черновик в интерфейсе: обязательно сообщи пользователю, что нужно проверить его в разделе GitHub и вручную нажать кнопку создания PR. Никогда не утверждай, что файл уже записан в репозиторий или PR создан. Не подготавливай изменения, если пользователь просит только объяснить или проанализировать код. Максимум 4 вызова инструментов за запрос."},...history,{role:"user",content:prompt}];
    const tools=[{type:"browser_search"},{type:"code_interpreter"},...githubTools];
    for(let iteration=0;iteration<5;iteration++){
      const response=await fetch("https://api.groq.com/openai/v1/chat/completions",{
        method:"POST",headers:{"Authorization":"Bearer "+groqAIKey,"Content-Type":"application/json"},
        body:JSON.stringify({model:GROQ_MODEL_ID,messages:requestMessages,tools,tool_choice:"auto",temperature:0.6,max_tokens:2500})
      });
      const result=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error("Groq HTTP "+response.status+": "+(result?.error?.message||result?.message||"ошибка запроса"));
      const message=result?.choices?.[0]?.message;
      if(!message)throw new Error("Groq вернул пустой ответ.");
      if(!Array.isArray(message.tool_calls)||!message.tool_calls.length){
        if(typeof message.content!=="string"||!message.content.trim())throw new Error("Groq не вернул текстовый ответ.");
        return message.content.trim();
      }
      requestMessages.push(message);
      for(const call of message.tool_calls.slice(0,4)){
        const name=call.function?.name||"";
        let args={};
        try{args=JSON.parse(call.function?.arguments||"{}");}catch(error){args={};}
        let output;
        try{output=await executeGitHubTool(name,args);}catch(error){output="Ошибка GitHub-инструмента: "+error.message;}
        requestMessages.push({role:"tool",tool_call_id:call.id,content:String(output).slice(0,18000)});
      }
    }
    throw new Error("Агент достиг лимита шагов работы с инструментами. Уточни запрос.");
  };
  const geminiRequest=async()=>{
    const contents=[...history.map(m=>({role:m.role==="assistant"?"model":"user",parts:[{text:m.content}]})),{role:"user",parts:[{text:prompt}]}];
    const response=await fetch("https://generativelanguage.googleapis.com/v1beta/models/"+GEMINI_MODEL_ID+":generateContent?key="+encodeURIComponent(geminiAIKey),{
      method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({systemInstruction:{parts:[{text:systemFor("gemini")}]},contents,generationConfig:{temperature:0.6,maxOutputTokens:2500}})
    });
    const result=await response.json().catch(()=>({}));
    if(!response.ok)throw new Error("Gemini HTTP "+response.status+": "+(result?.error?.message||"ошибка запроса"));
    const answer=result?.candidates?.[0]?.content?.parts?.map(part=>part.text||"").join("").trim();
    if(!answer)throw new Error("Gemini не вернул текстовый ответ.");
    return answer;
  };
  const failures=[];
  if(groqAIKey){
    try{
      const answer=await groqRequest();
      setCloudAIStatus("Ответ получен через Groq · GPT-OSS 120B","ready");
      return {text:answer,provider:"Groq · GPT-OSS 120B"};
    }catch(error){failures.push(error.message);}
  }
  if(geminiAIKey){
    try{
      const answer=await geminiRequest();
      setCloudAIStatus(groqAIKey?"Groq недоступен · сработал резерв Gemini 3.8 Flash":"Ответ получен через Gemini 3.8 Flash","ready");
      return {text:answer,provider:"Google Gemini 3.8 Flash"};
    }catch(error){failures.push(error.message);}
  }
  throw new Error("Не удалось получить ответ ни от одного провайдера. "+failures.join(" | "));
}
function setCloudAIStatus(message,state="idle"){
  const status=$("#cloud-ai-status"),indicator=$("#cloud-ai-indicator");
  if(status)status.textContent=message;
  if(indicator){indicator.dataset.state=state;indicator.textContent=state==="ready"?"●":state==="error"?"●":"●";}
}
$("#save-cloud-key")?.addEventListener("click",()=>{
  const field=$("#cloud-ai-key"),value=field?.value.trim()||"";
  if(!value){setCloudAIStatus("Вставьте ключ Groq.","error");return;}
  if(!/^gsk_[A-Za-z0-9_-]+$/.test(value)){setCloudAIStatus("Неверный формат ключа Groq. Обычно он начинается с gsk_.","error");return;}
  groqAIKey=value;field.value="";
  $("#forget-cloud-key").disabled=!(groqAIKey||geminiAIKey);
  setCloudAIStatus("Groq подключён. Gemini будет резервным провайдером, если его ключ добавлен.","ready");
});
$("#save-gemini-key")?.addEventListener("click",()=>{
  const field=$("#gemini-ai-key"),value=field?.value.trim()||"";
  if(!value){setCloudAIStatus("Вставьте ключ Google AI Studio.","error");return;}
  if(value.length<20||!/^[A-Za-z0-9_-]+$/.test(value)){setCloudAIStatus("Проверьте формат ключа Google AI Studio.","error");return;}
  geminiAIKey=value;field.value="";
  $("#forget-cloud-key").disabled=!(groqAIKey||geminiAIKey);
  setCloudAIStatus("Gemini подключён. При сбое Groq MyAI переключится на Google.","ready");
});
$("#forget-cloud-key")?.addEventListener("click",()=>{
  groqAIKey="";geminiAIKey="";
  ["#cloud-ai-key","#gemini-ai-key"].forEach(selector=>{const field=$(selector);if(field)field.value="";});
  $("#forget-cloud-key").disabled=true;
  setCloudAIStatus("Все облачные ключи удалены из памяти вкладки.","idle");
});

function stopLocalAI(){
  if(!localAIGenerating)return;
  if(localAIBackend==="webgpu"){
    try{localAIEngine?.interruptGenerate?.();}catch(error){console.warn("Не удалось прервать генерацию:",error);}
  }else{
    setLocalAIStatus("Остановка CPU-генерации будет завершена после текущего ответа.","loading");
  }
  localAIWasStopped=true;
  if(localAIBackend==="webgpu")localAIGenerating=false;
  const stop=$("#stop-local-ai");if(stop)stop.hidden=true;
}
$("#load-local-ai")?.addEventListener("click",loadLocalAI);
$("#stop-local-ai")?.addEventListener("click",stopLocalAI);

function activeProject(){ return projects.find(project => project.id === activeProjectId) || null; }
function selectedRepo(){ return activeProject()?.repository || ""; }
async function ensureConversation(title){
  if(!supabase||!currentSession)return null;
  if(activeConversationId)return activeConversationId;
  const {data,error}=await supabase.from("conversations").insert({owner_id:currentSession.user.id,project_id:activeProjectId||null,title:(title||"Новый чат").slice(0,120)}).select("id").single();
  if(error)throw error;activeConversationId=data.id;await loadProjectHistory(data.id);return activeConversationId;
}
async function saveChatMessage(role,content,taskId){
  if(!supabase||!currentSession||!activeConversationId)return;
  const {error}=await supabase.from("chat_messages").insert({owner_id:currentSession.user.id,conversation_id:activeConversationId,task_id:taskId||null,role,content:String(content).slice(0,30000)});
  if(error)console.warn("Chat history sync failed:",error.message);
}
function renderProjects(){
  const list=$("#projects-list"), select=$("#active-project");
  if(list) list.innerHTML=projects.length?projects.map(p=>`<div class="project-row"><span class="project-logo">${safe((p.name||"P").slice(0,1).toUpperCase())}</span><div><b>${safe(p.name)}</b><small>${safe(p.repository||"Репозиторий не указан")}</small></div><button type="button" class="secondary-button" data-select-project="${safe(p.id)}">${p.id===activeProjectId?"Выбран":"Выбрать"}</button></div>`).join(""):'<p class="security-note">Нет проектов. Добавьте первый или войдите в аккаунт.</p>';
  if(select){select.innerHTML='<option value="">Без проекта</option>'+projects.map(p=>`<option value="${safe(p.id)}">${safe(p.name)} · ${safe(p.repository||"без GitHub")}</option>`).join("");select.value=activeProjectId;}
}
const safe = value => String(value).replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
function loadTasks(){ try { const saved = JSON.parse(localStorage.getItem("vda.tasks")); return Array.isArray(saved) ? saved : initialTasks; } catch { return initialTasks; } }
function loadMessages(){try{const saved=JSON.parse(localStorage.getItem("vda.messages"));return Array.isArray(saved)?saved.slice(-100):[];}catch{return [];}}
function save(){ localStorage.setItem("vda.tasks", JSON.stringify(tasks)); }
function renderTasks(){
  const labels={queued:"В очереди",in_progress:"В работе",done:"Готово",cancelled:"Отменена",failed:"Ошибка","В очереди":"В очереди","В работе":"В работе","Готово":"Готово"};
  const row = t => `<div class="task-row"><button class="task-toggle ${t.status==="done"||t.status==="Готово"?"done":""}" data-cycle="${safe(t.id)}" aria-label="Изменить статус">${t.status==="done"||t.status==="Готово"?"✓":"○"}</button><div class="task-copy"><b>${safe(t.title)}</b><small>${safe(t.detail)}</small></div><button class="task-state ${t.status==="done"||t.status==="Готово"?"done":t.status==="in_progress"||t.status==="В работе"?"working":t.status==="failed"?"failed":""}" data-cycle="${safe(t.id)}">${labels[t.status]||safe(t.status)}</button>${t.agentRunId&&["in_progress","queued"].includes(t.status)?`<button class="task-cancel" data-cancel-run="${safe(t.agentRunId)}">Остановить</button>`:""}</div>`;
  $("#overview-tasks").innerHTML = tasks.slice(0,4).map(row).join("");
  $("#all-tasks").innerHTML = tasks.map(row).join("");
  const done = tasks.filter(t=>t.status==="done"||t.status==="Готово").length, open = tasks.length-done;
  $("#task-count").textContent = tasks.length; $("#open-count").textContent = String(open).padStart(2,"0");
  $("#total-count").textContent = `Всего задач: ${tasks.length}`;
  const pct = tasks.length ? Math.round(done/tasks.length*100) : 0;
  $("#progress").textContent = pct+"%"; $("#progress-bar").style.width = pct+"%";
}
function go(view){
  document.querySelectorAll(".view").forEach(el=>el.classList.toggle("active",el.id==="view-"+view));
  document.querySelectorAll(".nav-item").forEach(el=>el.classList.toggle("active",el.dataset.view===view));
  const names={overview:"Обзор",tasks:"Задачи",chat:"Чат с агентом",projects:"Проекты",github:"GitHub"};
  $("#crumb").textContent=names[view]||"Обзор";
}
function configReady(){
  return Boolean(CONFIG.SUPABASE_URL && CONFIG.SUPABASE_ANON_KEY && CONFIG.API_URL &&
    !/YOUR_|ВСТАВЬ|example\.com/i.test(CONFIG.SUPABASE_URL+CONFIG.SUPABASE_ANON_KEY+CONFIG.API_URL));
}
function setAuthUI(){
  const ready=configReady() && supabase;
  $("#auth-state").textContent = currentSession?.user?.email || (ready ? "Войдите, чтобы отправлять задачи ИИ" : "Добавьте настройки отдельного Supabase и Worker");
  $("#auth-badge").textContent = currentSession ? "ВЫ ВОШЛИ" : ready ? "ГОТОВ КО ВХОДУ" : "НЕ НАСТРОЕН";
  $("#google-login").hidden = Boolean(currentSession) || !ready;
  $("#logout").hidden = !currentSession;
  const patchButton=$("#propose-patch"); if(patchButton) patchButton.disabled=!(currentSession && lastSubmittedTask);
}
async function initAuth(){
  if(!configReady() || !window.supabase?.createClient){ setAuthUI(); return; }
  supabase = window.supabase.createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_ANON_KEY, {
    auth: { persistSession:true, autoRefreshToken:true, detectSessionInUrl:true }
  });
  const { data, error } = await supabase.auth.getSession();
  if(error) throw error;
  currentSession = data.session;
  setAuthUI();
  if(currentSession) await loadProjects();
  supabase.auth.onAuthStateChange((_event, session)=>{
    currentSession=session;
    setAuthUI();
    if(session) setTimeout(()=>loadProjects().catch(error=>{$("#auth-state").textContent="Ошибка загрузки проектов: "+error.message;}),0);
    else {
      projects=[]; activeProjectId=""; activeConversationId=null; messages=[];
      tasks=initialTasks.map(task=>({...task})); save(); renderTasks(); renderMessages(); renderProjects();
    }
  });
}
async function loadProjects(){
  if(!supabase||!currentSession)return;
  const {data,error}=await supabase.from("projects").select("id,name,repository,created_at").order("created_at",{ascending:false});
  if(error){$("#auth-state").textContent="Не удалось загрузить проекты: "+error.message;return;}
  projects=data||[];
  if(!projects.length){const seeded=await supabase.from("projects").insert({owner_id:currentSession.user.id,name:"MarginPilot",repository:"deadzello/marginpilot"}).select("id,name,repository,created_at").single();if(!seeded.error&&seeded.data)projects=[seeded.data];}
  if(!projects.some(p=>p.id===activeProjectId))activeProjectId=projects[0]?.id||"";
  renderProjects();
  const {data:cloudTasks,error:taskError}=await supabase.from("tasks").select("id,title,status,project_id,created_at").order("created_at",{ascending:false}).limit(100);
  if(!taskError&&cloudTasks){
    const activeIds=cloudTasks.map(t=>t.id);
    let runByTask={};
    if(activeIds.length){
      const {data:runs}=await supabase.from("agent_runs").select("id,task_id,status")
        .in("task_id",activeIds).in("status",["planned","queued","running"]);
      (runs||[]).forEach(run=>{runByTask[run.task_id]=run.id;});
    }
    tasks=cloudTasks.map(t=>({...t,agentRunId:runByTask[t.id]||null,detail:projects.find(p=>p.id===t.project_id)?.name||"Без проекта"}));
    save();renderTasks();
  }
  await loadProjectHistory();
}
async function loadProjectHistory(preferredId=null){
  if(!supabase||!currentSession)return;
  const query=supabase.from("conversations").select("id,title,created_at").order("created_at",{ascending:false}).limit(30);
  const {data:convs,error}=activeProjectId?await query.eq("project_id",activeProjectId):await query.is("project_id",null);
  const list=$("#conversation-history");
  if(list){
    list.innerHTML='<option value="">Выберите историю чата</option>'+(convs||[]).map(c=>`<option value="${safe(c.id)}">${safe(c.title)} · ${new Date(c.created_at).toLocaleDateString("ru-RU")}</option>`).join("");
  }
  if(error){$("#auth-state").textContent="Не удалось загрузить историю: "+error.message;return;}
  const selected=(convs||[]).find(c=>c.id===(preferredId||activeConversationId))||(convs||[])[0];
  if(!selected){activeConversationId=null;messages=[];renderMessages();if(list)list.value="";return;}
  activeConversationId=selected.id;
  if(list)list.value=selected.id;
  const {data:history,error:historyError}=await supabase.from("chat_messages").select("role,content,created_at").eq("conversation_id",activeConversationId).order("created_at",{ascending:true}).limit(100);
  if(!historyError){messages=(history||[]).map(m=>({role:m.role==="user"?"Вы":"Vlad Dev AI",text:m.content}));renderMessages();}
}
async function startNewConversation(){
  activeConversationId=null;messages=[];lastApprovalToken="";renderMessages();
  const list=$("#conversation-history");if(list)list.value="";
  $("#task-input")?.focus();
}
$("#active-project").addEventListener("change",()=>{activeProjectId=$("#active-project").value;activeConversationId=null;lastApprovalToken="";loadProjectHistory();});
$("#conversation-history").addEventListener("change",()=>{const id=$("#conversation-history").value;if(id)loadProjectHistory(id);});
$("#new-conversation").addEventListener("click",startNewConversation);
$("#project-form").addEventListener("submit",async e=>{
  e.preventDefault();if(!supabase||!currentSession){$("#auth-state").textContent="Сначала войдите через Google.";return;}
  const name=$("#project-name").value.trim(),repository=$("#project-repo").value.trim();
  if(!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)){alert("Укажите репозиторий в формате владелец/название.");return;}
  const {data,error}=await supabase.from("projects").insert({owner_id:currentSession.user.id,name,repository}).select("id,name,repository,created_at").single();
  if(error){$("#auth-state").textContent="Не удалось добавить проект: "+error.message;return;}
  projects.unshift(data);activeProjectId=data.id;renderProjects();$("#project-form").reset();
});
document.addEventListener("click",e=>{const pick=e.target.closest("[data-select-project]");if(pick){activeProjectId=pick.dataset.selectProject;activeConversationId=null;renderProjects();loadProjectHistory();}});
async function requestPlan(task){
  if(!supabase || !currentSession) throw new Error("Сначала войдите через Google.");
  const { data, error } = await supabase.auth.getSession();
  if(error || !data.session?.access_token) throw new Error("Сессия истекла. Войдите снова.");
  const response = await fetch(CONFIG.API_URL.replace(/\/$/,"")+"/api/agent/plan",{
    method:"POST",
    headers:{ "content-type":"application/json", "authorization":"Bearer "+data.session.access_token },
    body:JSON.stringify({task,repo:selectedRepo()})
  });
  const result = await response.json().catch(()=>({}));
  if(!response.ok) throw new Error(result.error || "Не удалось получить план от ИИ.");
  return result;
}

async function startAgentRun(runId){
  const {data,error}=await supabase.auth.getSession();
  if(error || !data.session?.access_token) throw new Error("Сессия истекла. Войдите снова.");
  const response=await fetch(CONFIG.API_URL.replace(/\/$/,"")+"/api/agent/start",{
    method:"POST",
    headers:{"content-type":"application/json","authorization":"Bearer "+data.session.access_token},
    body:JSON.stringify({run_id:runId})
  });
  const result=await response.json().catch(()=>({}));
  if(!response.ok) throw new Error(result.error||"Не удалось запустить фоновое выполнение.");
  return result;
}
async function cancelAgentRunFromUI(runId,task){
  if(!supabase||!currentSession||!runId)return;
  const {data,error}=await supabase.auth.getSession();
  if(error||!data.session?.access_token)throw new Error("Сессия истекла. Войдите снова.");
  const response=await fetch(CONFIG.API_URL.replace(/\/$/,"")+"/api/agent/cancel",{
    method:"POST",
    headers:{"content-type":"application/json","authorization":"Bearer "+data.session.access_token},
    body:JSON.stringify({run_id:runId})
  });
  const result=await response.json().catch(()=>({}));
  if(!response.ok)throw new Error(result.error||"Не удалось остановить задачу.");
  task.detail=result.message||"Остановка запрошена";
  if(result.status==="cancelled")task.status="cancelled";
  save();renderTasks();
}
async function watchAgentRun(runId,task,attempt=0){
  if(!supabase || attempt>=120) return;
  const {data:run,error}=await supabase.from("agent_runs")
    .select("status,progress,current_phase,result,error_message")
    .eq("id",runId).single();
  if(error || !run) return;
  const {data:steps}=await supabase.from("agent_run_steps")
    .select("step_number,title,status")
    .eq("run_id",runId).order("step_number");
  const stepRows=Array.isArray(steps)?steps:[];
  const completed=stepRows.filter(step=>step.status==="completed").length;
  task.status=run.status==="completed"?"done":run.status==="cancelled"?"cancelled":run.status==="failed"?"failed":"in_progress";
  task.detail=stepRows.length
    ? completed+"/"+stepRows.length+" этапов · "+(run.current_phase||run.status)
    : (run.current_phase||run.status);
  save();renderTasks();
  if(["completed","failed","cancelled","awaiting_approval"].includes(run.status)){
    const finalText=run.status==="completed"
      ? "Задача выполнена.\n\n"+(run.result||"Этапы завершены.")
      : "Выполнение остановлено: "+(run.error_message||run.current_phase||run.status);
    messages.push({role:"Vlad Dev AI",text:finalText});
    await saveChatMessage("assistant",finalText,task.id);
    renderMessages();
    return;
  }
  setTimeout(()=>watchAgentRun(runId,task,attempt+1),5000);
}

document.addEventListener("click",async e=>{
  const nav=e.target.closest("[data-view]"); if(nav) go(nav.dataset.view);
  const shortcut=e.target.closest("[data-go]"); if(shortcut) go(shortcut.dataset.go);
  const cancel=e.target.closest("[data-cancel-run]");
  if(cancel){
    const task=tasks.find(item=>String(item.agentRunId)===String(cancel.dataset.cancelRun));
    cancel.disabled=true;cancel.textContent="Останавливаю…";
    try{await cancelAgentRunFromUI(cancel.dataset.cancelRun,task);}
    catch(error){if(task)task.detail="Ошибка остановки: "+error.message;save();renderTasks();}
  }
  const cycle=e.target.closest("[data-cycle]"); if(cycle){
    const id=cycle.dataset.cycle, current=tasks.find(t=>String(t.id)===String(id));
    const normalized=current?.status==="В очереди"?"queued":current?.status==="В работе"?"in_progress":current?.status==="Готово"?"done":current?.status;
    const next=normalized==="queued"?"in_progress":normalized==="in_progress"?"done":"queued";
    tasks=tasks.map(t=>String(t.id)!==String(id)?t:{...t,status:next});save();renderTasks();
    if(supabase&&currentSession&&!String(id).startsWith("local-")){const {error}=await supabase.from("tasks").update({status:next}).eq("id",id);if(error)$("#auth-state").textContent="Не удалось обновить статус задачи: "+error.message;}
  }
  if(e.target.closest("#google-login")){
    if(!supabase) return;
    const redirectTo=window.location.origin+window.location.pathname;
    const {error}=await supabase.auth.signInWithOAuth({provider:"google",options:{redirectTo}});
    if(error) $("#auth-state").textContent="Ошибка входа: "+error.message;
  }
  if(e.target.closest("#logout") && supabase){
    await supabase.auth.signOut(); currentSession=null; setAuthUI();
  }
});
$("#task-form").addEventListener("submit",async e=>{
  e.preventDefault(); const input=$("#task-input"), value=input.value.trim(); if(!value)return;
  lastSubmittedTask=value;
  lastApprovalToken="";
  const applyButton=$("#apply-patch"); if(applyButton){applyButton.hidden=true;applyButton.disabled=true;}
  const patchButton=$("#propose-patch"); if(patchButton){patchButton.disabled=!(supabase && currentSession && activeProject());patchButton.textContent="Подготовить diff"}
  const task={id:`local-${Date.now()}`,title:value,detail:"Добавлено из чата · "+(currentSession?"ожидает ответа ИИ":"локальная очередь"),status:"В очереди",tag:"Новая задача"};
  tasks.unshift(task); save(); renderTasks(); input.value=""; go("chat");
  let cloudTaskId=null,agentRunId=null;
  if(supabase && currentSession){
    try{
      const {data,error}=await supabase.from("tasks").insert({owner_id:currentSession.user.id,project_id:activeProjectId||null,title:value,status:"queued"}).select("id").single();
      if(error)throw error;cloudTaskId=data.id;task.id=cloudTaskId;save();
      await ensureConversation(value);await saveChatMessage("user",value,cloudTaskId);
      const {data:run,error:runError}=await supabase.from("agent_runs").insert({
        owner_id:currentSession.user.id,task_id:cloudTaskId,conversation_id:activeConversationId,
        goal:value,status:"planning",current_phase:"Подготовка плана"
      }).select("id").single();
      if(runError) console.warn("Agent run persistence unavailable:",runError.message);
      else {agentRunId=run.id;task.agentRunId=agentRunId;}
    }catch(error){messages.push({role:"Vlad Dev AI",text:"Не удалось сохранить задачу в облаке: "+error.message});renderMessages();return;}
  }
  messages.push({role:"Вы",text:value});
  if(!supabase || !currentSession){
    if(groqAIKey||geminiAIKey){
      messages.push({role:"Vlad Dev AI",text:"Облачный ИИ обрабатывает запрос…"});renderMessages();
      localAIGenerating=true;localAIWasStopped=false;$("#stop-local-ai").hidden=false;
      try{
        const result=await askCloudAI(value);
        messages[messages.length-1]={role:"Vlad Dev AI",text:result.text};
        task.detail="Ответ получен · "+result.provider;task.status="done";save();renderTasks();
        $("#ai-result-panel").hidden=false;$("#ai-result").textContent=result.text;
      }catch(error){messages[messages.length-1]={role:"Vlad Dev AI",text:"Ошибка облачного ИИ: "+error.message};task.detail="Ошибка облачного ИИ";task.status="failed";save();renderTasks();}
      finally{localAIGenerating=false;$("#stop-local-ai").hidden=true;renderMessages();}
    }else if(localAIEngine && localAIReady){
      messages.push({role:"Vlad Dev AI",text:"Думаю локально…"});renderMessages();
      localAIGenerating=true;localAIWasStopped=false;$("#stop-local-ai").hidden=false;
      try{
        const answer=await askLocalAI(value,partial=>{
          messages[messages.length-1]={role:"Vlad Dev AI",text:partial};renderMessages();
        });
        messages[messages.length-1]={role:"Vlad Dev AI",text:answer||"Генерация остановлена."};
        task.detail=localAIWasStopped?"Генерация остановлена пользователем":"Ответ получен локальной моделью";task.status=localAIWasStopped?"cancelled":"done";save();renderTasks();
        $("#ai-result-panel").hidden=false;$("#ai-result").textContent=messages[messages.length-1].text;
      }catch(error){messages[messages.length-1]={role:"Vlad Dev AI",text:"Ошибка локальной модели: "+error.message};}
      finally{localAIGenerating=false;$("#stop-local-ai").hidden=true;renderMessages();}
    }else{
      messages.push({role:"Vlad Dev AI",text:"Задачу сохранил локально. Чтобы получать ответы, сначала нажмите «Запустить локальный ИИ» выше. Это бесплатно, без аккаунта и без API-ключа."});
    }
  } else {
    messages.push({role:"Vlad Dev AI",text:"Запрашиваю план выполнения…"});
    renderMessages();
    try {
      const result=await requestPlan(value);
      const plan=result.plan || "Модель не вернула план.";
      const inspected=result.inspected;
      const fileNote=inspected?.files?.length
        ? "\n\nФайлы, реально переданные модели: "+inspected.files.join(", ")
        : "\n\nИсходный код репозитория не передавался модели.";
      const steps=Array.isArray(result.steps)?result.steps.slice(0,8):[];
      const stepsNote=steps.length?"\n\nЭТАПЫ РАБОТЫ (пока запланированы, не выполнены):\n"+steps.map((step,index)=>(index+1)+". "+step.title+(step.details?"\n   "+step.details:"")).join("\n"):"";
      const planText=plan+stepsNote+fileNote;
      messages[messages.length-1]={role:"Vlad Dev AI",text:planText};
      await saveChatMessage("assistant",planText,cloudTaskId);
      task.detail=inspected?.file_count
        ? `Проанализировано файлов: ${inspected.file_count} · без изменений`
        : "План получен · исходники не анализировались";
      task.status="in_progress"; save(); renderTasks();
      if(cloudTaskId) await supabase.from("tasks").update({status:"in_progress",plan:planText.slice(0,30000)}).eq("id",cloudTaskId);
      if(agentRunId){
        const steps=Array.isArray(result.steps)?result.steps.slice(0,8):[];
        let stepsSaved=true;
        if(steps.length){
          const {error:stepError}=await supabase.from("agent_run_steps").insert(steps.map((step,index)=>({
            owner_id:currentSession.user.id,run_id:agentRunId,step_number:index+1,
            title:String(step.title||"Этап "+(index+1)).slice(0,200),
            details:typeof step.details==="string"?step.details.slice(0,4000):null,status:"queued"
          })));
          if(stepError){stepsSaved=false;console.warn("Agent step persistence unavailable:",stepError.message);}
        }
        await supabase.from("agent_runs").update({status:"planned",result:planText.slice(0,30000),current_phase:steps.length?"План разбит на "+steps.length+" этапов":"Ответ подготовлен",progress:steps.length?15:20,finished_at:null}).eq("id",agentRunId);
        if(steps.length && stepsSaved){
          task.detail="План сохранён · запуск очереди…";
          try{
            await startAgentRun(agentRunId);
            task.detail="В очереди · этапов: "+steps.length;
            watchAgentRun(agentRunId,task);
          }catch(startError){
            task.detail="План сохранён · запуск не выполнен: "+startError.message;
          }
        }else if(steps.length){
          task.detail="План сохранён, но этапы не удалось записать · запуск отменён";
        }
      }
      $("#ai-result-panel").hidden=false; $("#ai-result").textContent=planText;
    } catch(error) {
      messages[messages.length-1]={role:"Vlad Dev AI",text:"Не удалось получить план: "+error.message};
      await saveChatMessage("assistant","Не удалось получить план: "+error.message,cloudTaskId);
      if(agentRunId) await supabase.from("agent_runs").update({status:"failed",error_message:String(error.message).slice(0,1000),current_phase:"Ошибка",finished_at:new Date().toISOString()}).eq("id",agentRunId);
    }
  }
  renderMessages();
});
function renderMessages(){
  try{localStorage.setItem("vda.messages",JSON.stringify(messages.slice(-100)));}catch(error){console.warn("Не удалось сохранить историю чата:",error);}
  $("#messages").innerHTML=messages.map(m=>`<div class="message ${m.role==="Вы"?"user":""}"><b>${safe(m.role)}</b><p>${safe(m.text).replace(/\n/g,"<br>")}</p></div>`).join("");
}
$("#task-input").addEventListener("keydown",e=>{if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();$("#task-form").requestSubmit();}});

// Authenticated text-document analysis (TXT, MD, CSV, TSV, JSON; max 18 KB).
function bytesToBase64(bytes){
  let binary="";
  for(let offset=0;offset<bytes.length;offset+=0x8000) binary+=String.fromCharCode(...bytes.subarray(offset,offset+0x8000));
  return btoa(binary);
}
$("#document-form").addEventListener("submit",async event=>{
  event.preventDefault();
  const file=$("#document-file").files?.[0],status=$("#document-status"),button=$("#analyze-document");
  if(!file){status.textContent="Сначала выберите файл.";return;}
  if(!/\.(txt|md|csv|tsv|json)$/i.test(file.name)){status.textContent="Поддерживаются только TXT, MD, CSV, TSV и JSON.";return;}
  if(file.size>18*1024){status.textContent="Файл больше лимита 18 КБ. Уменьшите его и повторите.";return;}
  if(file.size===0){status.textContent="Файл пустой.";return;}
  if(localAIEngine&&localAIReady){
    button.disabled=true;button.textContent="Анализирую локально…";status.textContent="Содержимое читается в браузере и не отправляется на сервер.";
    try{
      const content=await file.text();
      const question=$("#document-question").value.trim()||"Кратко проанализируй документ, выдели ключевые данные, закономерности и практические выводы.";
      const output=await askLocalAI("Имя файла: "+file.name+"\n\nЗАДАНИЕ: "+question+"\n\nСОДЕРЖИМОЕ ДОКУМЕНТА:\n"+content);
      const transcript="Анализ файла: "+file.name+"\n\n"+output;
      messages.push({role:"Вы",text:"Проанализируй локально файл: "+file.name},{role:"Vlad Dev AI",text:transcript});
      renderMessages();$("#ai-result-panel").hidden=false;$("#ai-result").textContent=transcript;
      status.textContent="Готово. Файл обработан локально.";$("#document-form").reset();
    }catch(error){status.textContent="Ошибка локального анализа: "+error.message;}
    finally{button.disabled=false;button.textContent="Анализировать файл";}
    return;
  }
  if(!supabase||!currentSession){status.textContent="Запустите локальный ИИ выше, чтобы анализировать файлы без аккаунта.";return;}
  button.disabled=true;button.textContent="Анализирую…";status.textContent="Передаю файл защищённому API. Файл не сохраняется в хранилище.";
  try{
    const bytes=new Uint8Array(await file.arrayBuffer());
    const {data,error}=await supabase.auth.getSession();
    if(error||!data.session?.access_token)throw new Error("Сессия истекла. Войдите снова.");
    const response=await fetch(CONFIG.API_URL.replace(/\/$/,"")+"/api/agent/analyze-document",{
      method:"POST",headers:{"content-type":"application/json","authorization":"Bearer "+data.session.access_token},
      body:JSON.stringify({filename:file.name,content_base64:bytesToBase64(bytes),question:$("#document-question").value.trim()})
    });
    const result=await response.json().catch(()=>({}));
    if(!response.ok)throw new Error(result.error||"Не удалось проанализировать файл.");
    const output="АНАЛИЗ ФАЙЛА: "+result.filename+" ("+result.format+", "+result.bytes+" байт)\n\n"+result.answer;
    await ensureConversation("Анализ документа: "+file.name);
    messages.push({role:"Вы",text:"Проанализируй файл: "+file.name},{role:"Vlad Dev AI",text:output});
    renderMessages();await saveChatMessage("user","Проанализируй файл: "+file.name);await saveChatMessage("assistant",output);
    $("#ai-result-panel").hidden=false;$("#ai-result").textContent=output;
    status.textContent="Готово. Результат добавлен в чат.";$("#document-form").reset();
  }catch(error){status.textContent="Ошибка: "+error.message;}
  finally{button.disabled=false;button.textContent="Анализировать файл";}
});

$("#propose-patch").addEventListener("click",async()=>{
  if(!lastSubmittedTask || !supabase || !currentSession || !selectedRepo()) return;
  const button=$("#propose-patch");
  const applyButton=$("#apply-patch");
  button.disabled=true; button.textContent="Готовлю diff…";
  if(applyButton){applyButton.hidden=true;applyButton.disabled=true;}
  lastApprovalToken="";
  try {
    const {data,error}=await supabase.auth.getSession();
    if(error || !data.session?.access_token) throw new Error("Сессия истекла. Войдите снова.");
    const response=await fetch(CONFIG.API_URL.replace(/\/$/,"")+"/api/agent/propose",{
      method:"POST",headers:{"content-type":"application/json","authorization":"Bearer "+data.session.access_token},
      body:JSON.stringify({task:lastSubmittedTask,repo:selectedRepo()})
    });
    const result=await response.json().catch(()=>({}));
    if(!response.ok) throw new Error(result.error || "Не удалось подготовить diff.");
    const proposal=result.proposal;
    const details=(proposal.changes||[]).map(change=>"ФАЙЛ: "+change.path+"\nПРИЧИНА: "+change.reason+"\n\n"+change.unified_diff).join("\n\n------------------------------\n\n");
    const checks=(proposal.checks||[]).map(item=>"• "+item).join("\n");
    const applyNote=(proposal.changes||[]).length===0?"\n\nИзменения файлов не предложены.":result.can_apply?"\n\nПосле отдельного подтверждения можно создать ветку и Pull Request.":"\n\nПодключение прав на запись и ключа подтверждения не настроено. Доступен только просмотр diff.";
    const output=proposal.summary+"\n\n"+(details||"Изменения файлов не предложены.")+(checks?"\n\nПРОВЕРКИ\n"+checks:"")+applyNote+"\n\nРЕЖИМ: ПРЕДПРОСМОТР. ИЗМЕНЕНИЯ ЕЩЁ НЕ ПРИМЕНЕНЫ.";
    $("#ai-result-panel").hidden=false; $("#ai-result").textContent=output;
    messages.push({role:"Vlad Dev AI · diff preview",text:output}); renderMessages();
    await saveChatMessage("assistant",output);
    lastApprovalToken=result.approval_token || "";
    if(applyButton && result.can_apply && lastApprovalToken){
      applyButton.hidden=false;applyButton.disabled=false;
      applyButton.textContent="Подтвердить и создать Pull Request";
    }
    button.disabled=false;button.textContent="Обновить diff";
  } catch(error) {
    button.disabled=false; button.textContent="Повторить подготовку diff";
    messages.push({role:"Vlad Dev AI",text:"Не удалось подготовить diff: "+error.message}); renderMessages();
  }
});
$("#apply-patch").addEventListener("click",async()=>{
  if(!lastApprovalToken || !supabase || !currentSession) return;
  if(!window.confirm("Подтвердить создание отдельной GitHub-ветки и Pull Request? Основная ветка не изменится.")) return;
  const button=$("#apply-patch");button.disabled=true;button.textContent="Создаю ветку и PR…";
  try{
    const {data,error}=await supabase.auth.getSession();
    if(error || !data.session?.access_token) throw new Error("Сессия истекла. Войдите снова.");
    const response=await fetch(CONFIG.API_URL.replace(/\/$/,"")+"/api/agent/apply",{
      method:"POST",headers:{"content-type":"application/json","authorization":"Bearer "+data.session.access_token},
      body:JSON.stringify({approval_token:lastApprovalToken})
    });
    const result=await response.json().catch(()=>({}));
    if(!response.ok) throw new Error(result.error || "Не удалось создать Pull Request.");
    const message="Создан Pull Request №"+result.pull_request_number+". Основная ветка не изменена и автоматического слияния не было.\n"+result.pull_request_url;
    messages.push({role:"Vlad Dev AI",text:message});renderMessages();
    await saveChatMessage("assistant",message);
    $("#ai-result").textContent += "\n\n"+message;
    button.textContent="Pull Request создан";
    lastApprovalToken="";
  }catch(error){
    button.disabled=false;button.textContent="Повторить создание Pull Request";
    messages.push({role:"Vlad Dev AI",text:"Не удалось применить одобренное изменение: "+error.message});renderMessages();
  }
});

renderTasks();
renderProjects();
renderMessages();
initAuth().catch(error=>{$("#auth-state").textContent="Не удалось инициализировать аккаунт: "+error.message;setAuthUI();});
