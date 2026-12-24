// Mila.Desk. Copyright (c) 2026 Jhoun Milanes (Milanes Production). All rights reserved. See LICENSE.txt. MD-ORIGIN-7F3A91C2
/* Mila.Desk core — pure, dependency-free helpers shared by the service worker,
 * the content script and the popup. Everything here is deterministic and has no
 * access to chrome.*, the DOM or the network, so it can be tested with jsc.
 * Loaded via importScripts (background), the manifest content_scripts list
 * (content.js) and a <script> tag (popup.html).
 */
(function(root){
  "use strict";
  // Visible text goes through MilaI18n when the page loaded it (popup and Amazon pages);
  // elsewhere (service worker, tests) it stays in Spanish.
  const tr=(text,vars)=>{
    if(root.MilaI18n) return root.MilaI18n.t(text,vars);
    return vars?String(text).replace(/\{(\w+)\}/g,(m,k)=>Object.prototype.hasOwnProperty.call(vars,k)?String(vars[k]):m):text;
  };

  const ENTITY_RE=/(\d+#ENTITY[A-Z0-9_-]+)/i;

  // Lenient base64 decoder: accepts URL-safe alphabets and missing padding.
  // Returns a binary string, or "" when the value is not base64.
  function decodeBase64Loose(value){
    let s=String(value||"").trim();
    if(s.startsWith("ctx:")) s=s.slice(4);
    s=s.replace(/-/g,"+").replace(/_/g,"/");
    if(!s || !/^[A-Za-z0-9+/]+=*$/.test(s) || s.replace(/=+$/,"").length%4===1) return "";
    s=s.replace(/=+$/,"");
    s+="=".repeat((4-s.length%4)%4);
    try{ return atob(s); }catch{ return ""; }
  }

  // Extract an Amazon channel entity id ("123#ENTITY…") from a raw value or from
  // a base64 context token. Replaces the double-escaped regexes of 25.2.7.
  function extractEntityId(value){
    const raw=String(value||"");
    const direct=raw.match(ENTITY_RE);
    if(direct) return direct[1];
    const decoded=decodeBase64Loose(raw);
    const match=decoded && decoded.match(ENTITY_RE);
    return match?match[1]:"";
  }

  // The key persisted as creator_conversations.amazon_channel_key.
  // Every existing row uses "ctx:<contextValidatorToken>", so this keeps that exact
  // format. A DOM-derived key (assigned by brand name) is never used as identity:
  // it caused collisions and mixed key formats between runs.
  function conversationStorageKey(channel){
    const token=String(channel?.contextValidatorToken||"").trim();
    return token?"ctx:"+token:"";
  }

  // Read-only diagnostics about a context token. Never returns the token itself.
  function analyzeContextToken(token, actorName=""){
    const decoded=decodeBase64Loose(token);
    const name=String(actorName||"").trim();
    return {
      decodable:!!decoded,
      entityId:extractEntityId(token),
      containsActorName:!!(decoded && name && decoded.includes(name))
    };
  }

  function summarizeKeyDiagnostics(channels, actorName=""){
    const entities=new Map();
    const out={tokens:0,decodable:0,withEntity:0,distinctEntities:0,entitiesWithSeveralTokens:0,containsActorName:0,missingActorName:0,actorName:String(actorName||"")};
    for(const channel of channels||[]){
      const token=String(channel?.contextValidatorToken||"").trim();
      if(!token) continue;
      out.tokens++;
      const info=analyzeContextToken(token,actorName);
      if(info.decodable) out.decodable++;
      if(info.containsActorName) out.containsActorName++; else if(info.decodable) out.missingActorName++;
      if(info.entityId){ out.withEntity++; entities.set(info.entityId,(entities.get(info.entityId)||0)+1); }
    }
    out.distinctEntities=entities.size;
    for(const n of entities.values()) if(n>1) out.entitiesWithSeveralTokens++;
    return out;
  }

  // Amazon embeds the actorName sent in the request inside contextValidatorToken
  // (page 1 is requested without actorName → "Milanes.ss"; pages 2+ with the
  // profile name → "Mila.Desk"). A conversation that crosses the page-1 boundary
  // therefore gets a new ctx: key. Verified 2026-11-02: 1,336 rows, 1,115 entities,
  // 221 entities stored twice (one row per context). The entity id is the stable
  // identity; these helpers map it back to the key already stored in Supabase.

  // rows: [{amazon_channel_key, updated_at}] → {entityId: most recently updated key}
  function buildEntityKeyMap(rows){
    const map={}, at={};
    for(const row of rows||[]){
      const key=String(row?.amazon_channel_key||"");
      const entity=extractEntityId(key);
      if(!entity) continue;
      const time=Date.parse(row?.updated_at||"")||0;
      if(!(entity in map) || time>at[entity]){ map[entity]=key; at[entity]=time; }
    }
    return map;
  }

  // Key to persist for a channel: the existing row for the same entity when there
  // is one (no new duplicate row), otherwise the usual ctx:<token>.
  function resolveStorageKey(channel, keyByEntity){
    const fresh=conversationStorageKey(channel);
    const entity=extractEntityId(channel?.contextValidatorToken);
    const existing=entity && keyByEntity ? keyByEntity[entity] : "";
    return {key:existing||fresh,entity,reused:!!existing && existing!==fresh};
  }

  // --- Fast conversation analysis (25.9.0) ---------------------------------------
  // Amazon's conversation index carries lastMsgTimeStamp (epoch ms, verified
  // 2026-11-03) and lists conversations newest first. 25.2.x read lastActivityAt /
  // lastMessageAt, which do not exist, so last_activity_at was always empty.
  function lastMessageIso(channel){
    const ms=Number(channel?.lastMsgTimeStamp);
    return Number.isFinite(ms) && ms>1e12 ? new Date(ms).toISOString() : null;
  }

  // rows: [{amazon_channel_key, updated_at, last_activity_at}] → per Amazon entity,
  // the stored key to reuse and the newest last activity already analyzed.
  function buildEntityIndex(rows){
    const keyByEntity=buildEntityKeyMap(rows);
    const lastActivityByEntity={};
    for(const row of rows||[]){
      const entity=extractEntityId(row?.amazon_channel_key);
      const ms=Date.parse(row?.last_activity_at||"");
      if(!entity || !Number.isFinite(ms)) continue;
      if(!(entity in lastActivityByEntity) || ms>lastActivityByEntity[entity]) lastActivityByEntity[entity]=ms;
    }
    return {keyByEntity,lastActivityByEntity};
  }

  // "Actualizar conversaciones": analyze a conversation only when it is new, was
  // never analyzed with a date, or has a message newer than the stored one.
  function needsAnalysis(channel,knownLastActivityMs){
    const ms=Number(channel?.lastMsgTimeStamp);
    if(!Number.isFinite(ms) || ms<=0) return true;
    if(knownLastActivityMs==null || !Number.isFinite(Number(knownLastActivityMs))) return true;
    return ms>Number(knownLastActivityMs)+1000;
  }

  // PostgREST bulk upserts need the same columns in every row of one request.
  function groupRowsByColumns(rows){
    const groups=new Map();
    for(const row of rows||[]){
      const signature=Object.keys(row).sort().join(",");
      if(!groups.has(signature)) groups.set(signature,[]);
      groups.get(signature).push(row);
    }
    return [...groups.values()];
  }

  // Run worker(item, index) over items with at most `concurrency` in flight. The
  // first error stops new work; it is rethrown once the running ones finish.
  async function runPool(items,worker,{concurrency=3}={}){
    let next=0, failure=null;
    const lane=async()=>{
      while(!failure && next<items.length){
        const index=next++;
        try{ await worker(items[index],index); }
        catch(error){ if(!failure) failure=error; }
      }
    };
    await Promise.all(Array.from({length:Math.max(1,Math.min(concurrency,items.length))},lane));
    if(failure) throw failure;
  }

  // Prefer results from the current local analysis, then the most recently updated.
  // Last activity in Amazon of a result. Supabase writes "2026-11-05 03:58:02.036+00",
  // which not every engine parses, so it is turned into ISO first.
  const activityMs=r=>Date.parse(String(r?.fechaActividad||"").trim().replace(" ","T").replace(/([+-]\d{2})$/,"$1:00"))||0;
  function preferResult(candidate, current){
    // A conversation seen with newer activity wins wherever it comes from: a browser that
    // analyzed before the brand replied must not hide the reply another copy saved in the
    // cloud (AOC, reported by the owner 2026-11-12). Same or unknown activity: as before.
    const a=activityMs(candidate), b=activityMs(current);
    if(a&&b&&a!==b) return a>b;
    const candidateLocal=candidate?.source!=="cloud", currentLocal=current?.source!=="cloud";
    if(candidateLocal!==currentLocal) return candidateLocal;
    return (Date.parse(candidate?.updatedAt||"")||0)>(Date.parse(current?.updatedAt||"")||0);
  }

  // One entry per Amazon conversation for display and counters. Rows without an
  // entity are kept as they are. Nothing is deleted from storage or Supabase.
  // Cloud and this browser's results by conversation key: the browser's copy only replaces
  // the cloud's when it is not older (preferResult).
  function mergeCloudAndLocalResults(cloud,local){
    const out={...(cloud||{})};
    for(const [key,result] of Object.entries(local||{})) if(!(key in out)||preferResult(result,out[key])) out[key]=result;
    return out;
  }
  function dedupeResultsByEntity(results){
    const out={}, byEntity=new Map();
    let duplicates=0;
    for(const [key,result] of Object.entries(results||{})){
      const entity=result?.amazonEntityId||extractEntityId(key);
      if(!entity){ out[key]=result; continue; }
      const previous=byEntity.get(entity);
      if(!previous){ byEntity.set(entity,{key,result}); continue; }
      duplicates++;
      if(preferResult(result,previous.result)) byEntity.set(entity,{key,result});
    }
    for(const {key,result} of byEntity.values()) out[key]=result;
    return {results:out,duplicates};
  }

  // 📉 Less traffic (owner, 2026-12-02): the popup downloaded every conversation each time it
  // opened. Now, for the same account with results in this browser, it only asks for rows changed
  // since the newest one it saw (minus a margin for clocks: updated_at is written by each browser),
  // and does a full download once a day so anything missed is fixed the same day.
  const CLOUD_FULL_EVERY_MS=24*3600000, CLOUD_DELTA_MARGIN_MS=10*60000;
  function cloudSyncPlan({sameUser,hasLocal,fullAt,newestAt,now=Date.now()}={}){
    const full=Date.parse(fullAt||""), newest=Date.parse(newestAt||"");
    if(!sameUser||!hasLocal||!full||!newest||now-full>=CLOUD_FULL_EVERY_MS||full>now+CLOUD_DELTA_MARGIN_MS) return {full:true,since:null};
    return {full:false,since:new Date(newest-CLOUD_DELTA_MARGIN_MS).toISOString()};
  }
  // The newest updated_at among the rows and the one already known.
  function newestUpdatedAt(rows,known){
    let best=Date.parse(known||"")||0;
    for(const row of rows||[]){ const t=Date.parse(row?.updated_at||"")||0; if(t>best) best=t; }
    return best?new Date(best).toISOString():null;
  }

  // Build the creator_conversations upsert payload. Columns without a real value are
  // omitted so PostgREST's merge-duplicates never overwrites stored data with null.
  function buildConversationUpsertRow(row, userId){
    if(!row?.amazon_channel_key || !userId) return null;
    const payload={
      user_id:userId,
      amazon_channel_key:String(row.amazon_channel_key),
      brand_name:String(row.brand_name||""),
      classification:String(row.classification||"REVISAR"),
      total_messages:Number(row.total_messages)||0,
      brand_messages:Number(row.brand_messages)||0,
      creator_messages:Number(row.creator_messages)||0,
      updated_at:new Date().toISOString()
    };
    if(row.last_sender) payload.last_sender=String(row.last_sender);
    if(row.last_activity_at) payload.last_activity_at=row.last_activity_at;
    if(row.conversation_url) payload.conversation_url=String(row.conversation_url);
    // Amazon entity id (column added 2026-11-03): only in the exact format the
    // database accepts, so a bad value never makes the whole upsert fail.
    const entity=row.amazon_entity_id||extractEntityId(String(row.amazon_channel_key).replace(/^ctx:/,""));
    if(/^\d+#ENTITY[A-Za-z0-9_-]+$/.test(String(entity||""))) payload.amazon_entity_id=String(entity);
    return payload;
  }

  // A result produced from a failed Amazon request must never replace cloud data.
  function shouldSyncResult(result){
    return !!result && !result.error && !!result.marca;
  }

  function isRetryableStatus(status){
    return !status || status===429 || status>=500;
  }

  async function retryAsync(task,{maxRetries=3,baseDelayMs=1500,sleep,shouldRetry=()=>true}={}){
    const wait=sleep||(ms=>new Promise(r=>setTimeout(r,ms)));
    let attempt=0;
    for(;;){
      try{ return await task(attempt); }
      catch(error){
        attempt++;
        if(attempt>maxRetries || !shouldRetry(error)) throw error;
        await wait(baseDelayMs*attempt);
      }
    }
  }

  // Paginate Amazon's /connect/api/chat/get index. fetchPage({page,nextToken,actorId})
  // must resolve to {status,data}. The request itself is built by the caller so the
  // exact parameters/headers used by 25.2.6 are preserved.
  // Never throws after page 1: a later failure returns the collected records with
  // complete:false and a stopReason, so the analysis can continue and be flagged.
  async function paginateConversationIndex({fetchPage,sleep,maxPages=100,pageDelayMs=250,maxRetries=3,retryBaseMs=1500,maxConsecutiveEmptyPages=3,onPage}={}){
    const wait=sleep||(ms=>new Promise(r=>setTimeout(r,ms)));
    const records=[], pageAudit=[], seenTokens=new Set();
    let nextToken=null, page=0, actorId="", complete=false, stopReason="", emptyRun=0, retries=0, lastError="";
    for(;;){
      page++;
      let response=null, attempt=0, failure="";
      for(;;){
        try{ response=await fetchPage({page,nextToken,actorId}); failure=""; }
        catch(error){ response=null; failure=String(error?.message||error); }
        const status=Number(response?.status||0);
        if(response && status>=200 && status<300) break;
        failure=failure||`HTTP ${status}`;
        if(!isRetryableStatus(status) || attempt>=maxRetries) break;
        attempt++; retries++;
        await wait(retryBaseMs*attempt);
      }
      const status=Number(response?.status||0);
      if(!(response && status>=200 && status<300)){
        lastError=failure;
        if(page===1){ const e=new Error(status===429?tr("Amazon limitó temporalmente las solicitudes (HTTP 429) al cargar la página 1."):tr("Amazon devolvió {failure} al cargar las conversaciones.",{failure})); e.status=status; throw e; }
        stopReason=status===429?"rate_limited":"page_error";
        break;
      }
      const data=response.data;
      const address=data?.responses?.[0]?.addresses?.[0];
      if(!address){
        if(page===1) throw new Error(tr("La respuesta de Amazon no contiene el listado de conversaciones esperado."));
        stopReason="invalid_response"; lastError="addresses[0] ausente";
        break;
      }
      if(!actorId) actorId=String(address.actorId||"").trim();
      const batch=Array.isArray(address.addressBook)?address.addressBook:[];
      records.push(...batch);
      nextToken=address.nextToken||null;
      const audit={
        page,
        addressBookCount:batch.length,
        cumulativeRecords:records.length,
        nextTokenPresent:Boolean(nextToken),
        nextTokenFieldPresent:Object.prototype.hasOwnProperty.call(address,"nextToken"),
        hasMore:address.hasMore??address.hasNextPage??data?.hasMore??data?.hasNextPage??null,
        totalCount:address.totalCount??address.totalRecords??data?.totalCount??data?.totalRecords??null,
        addressKeys:Object.keys(address).sort(),
        retries:attempt
      };
      pageAudit.push(audit);
      if(onPage) await onPage(audit,records.length);
      if(!nextToken){ complete=true; stopReason="no_next_token"; break; }
      if(!actorId){ stopReason="missing_actor_id"; break; }
      if(seenTokens.has(nextToken)){ stopReason="repeated_next_token"; break; }
      seenTokens.add(nextToken);
      emptyRun=batch.length?0:emptyRun+1;
      if(emptyRun>=maxConsecutiveEmptyPages){ stopReason="empty_pages"; break; }
      if(page>=maxPages){ stopReason="max_pages"; break; }
      await wait(pageDelayMs);
    }
    return {records,actorId,pages:page,complete,stopReason,pageAudit,retries,lastError};
  }

  function dedupeByContextToken(records){
    const channels=[], seen=new Set();
    let missing=0, duplicates=0;
    for(const item of records||[]){
      const key=String(item?.contextValidatorToken||"").trim();
      if(!key){ missing++; continue; }
      if(seen.has(key)){ duplicates++; continue; }
      seen.add(key); channels.push(item);
    }
    return {channels,missingContextValidatorToken:missing,duplicateContextValidatorToken:duplicates};
  }

  // Local keys that describe one Mila.Desk account and must not survive a logout.
  const USER_BOUND_LOCAL_KEYS=[
    "acaResultados","acaResultadosUserId","acaHistorialAnalisis","acaUltimoAnalisis","acaUltimoAnalisisGuardadoAt",
    "acaUnreadStop","acaUltimoAnalisisNube","acaUltimoAnalisisNubeError","acaUltimoAnalisisNubeGuardadoAt","acaAnalysisHistoryCloudLoadedAt",
    "acaColaboraciones","acaColaboracionesUserId","acaSupabaseSync","acaUltimoErrorSupabase","acaUltimaMarcaSupabase",
    "acaSupabaseSyncFinishedAt","acaApiPaginationAudit","acaApiPaginationSummary","acaApiActorId","acaApiActorName",
    "acaKeyDiagnostics","acaConversacionesDetectadas","acaPaginasConversaciones","acaCloudConversationCount","acaCloudLoadedAt",
    "acaCloudRowCount","acaCloudDuplicateRowsHidden","acaCloudFullAt","acaCloudNewestAt",
    "acaUltimaMarcaAbierta","acaUltimaBusqueda","acaCreatorConnectionsUrl","acaSourceUrl","acaApiPhase3Test",
    "acaFechaInicio","acaFechaFin","acaUltimaMarca","acaHasAnalyzed","acaProcesadas","acaTotalEsperado","milaUsePending"
  ];

  // Backup content limited to the current account: other users' scoped caches and
  // the in-progress run bookkeeping are excluded.
  function filterBackupData(data, currentUserId){
    const out={};
    for(const [key,value] of Object.entries(data||{})){
      const scoped=key.match(/^milaVi:user:([^:]+):/);
      if(scoped && scoped[1]!==currentUserId) continue;
      if(/^acaAnalysis(RunId|OwnerUserId|CancelledRunId)$/.test(key)) continue;
      if(["acaProcesadas","acaTotalEsperado","acaEstadoProceso","acaUltimaMarca","milaKeptSession"].includes(key)) continue;
      out[key]=value;
    }
    return out;
  }

  // VIP brands (owner's request 2026-12-03): brands the creator trusts, marked with a star and
  // a gold border. Kept in Supabase (vip_brands); this browser's copy is
  // {userId, brands:{normalized name: shown name}, cloud}, tagged with the owner so another
  // account on the same Chrome never sees them.
  const VIP_BRANDS_MAX=500;
  function vipBrandsFor(stored, userId){
    const v=stored&&typeof stored==="object"?stored:{};
    if(!userId||v.userId!==userId||!v.brands||typeof v.brands!=="object") return {};
    return v.brands;
  }
  function setVipBrand(stored, userId, brand, on){
    if(!userId) throw new Error("no user");
    const name=String(brand||"").trim().replace(/\s+/g," ").slice(0,200);
    const key=normalizeBrand(name);
    if(!key) throw new Error("no brand");
    const brands={...vipBrandsFor(stored,userId)};
    if(on){ if(!brands[key]&&Object.keys(brands).length>=VIP_BRANDS_MAX) throw new Error("limit"); brands[key]=name; }
    else delete brands[key];
    return {userId,brands};
  }

  // 📌 Leer después (owner, 2026-12-04): Amazon shows its red dot while a chat's last read time is
  // older than its last message (checked in Amazon's chat code 2026-12-04) and clears it as soon as
  // the chat is opened, also by an analysis. → the brands of the chats with the dot, newest first.
  function unreadChannelBrands(channels){
    const out=[], seen=new Set(), list=Array.isArray(channels)?channels:[];
    // Without Amazon's read time in the list (another format) nothing is called unread.
    if(!list.some(c=>c&&"lastReadMsgTimeStamp" in c)) return out;
    for(const c of list){
      const last=Number(c?.lastMsgTimeStamp)||0, read=Number(c?.lastReadMsgTimeStamp)||0;
      const name=String(c?.actorName||"").trim().replace(/\s+/g," ").slice(0,200), key=normalizeBrand(name);
      if(!last||read>=last||!key||seen.has(key)) continue;
      seen.add(key); out.push(name);
    }
    return out;
  }

  // Restored backups may not inject another account's scoped data.
  function filterRestoreData(data, currentUserId){
    const out=filterBackupData(data,currentUserId);
    if(out.acaResultadosUserId && out.acaResultadosUserId!==currentUserId){
      for(const key of USER_BOUND_LOCAL_KEYS) delete out[key];
    }
    if(out.acaColaboracionesUserId && out.acaColaboracionesUserId!==currentUserId){
      delete out.acaColaboraciones; delete out.acaColaboracionesUserId;
    }
    if(out.milaVipBrands && out.milaVipBrands.userId!==currentUserId) delete out.milaVipBrands;
    if(out.milaReadLater && out.milaReadLater.userId!==currentUserId) delete out.milaReadLater;
    return out;
  }

  const ACTIVE_ANALYSIS_STATES=["OBTENIENDO_CONVERSACIONES","PROCESANDO_API","ABRIENDO_CHAT","PROCESANDO","PROBANDO_MENSAJES"];

  // An "in progress" state whose heartbeat is older than maxIdleMs belongs to a
  // run whose tab was closed or reloaded; it must not block a new analysis forever.
  function isAnalysisActive(state, lastSavedIso, now=Date.now(), maxIdleMs=5*60*1000){
    if(!ACTIVE_ANALYSIS_STATES.includes(String(state||""))) return false;
    const last=Date.parse(lastSavedIso||"");
    if(!Number.isFinite(last)) return false;
    return now-last<maxIdleMs;
  }
  // Words for the user while an analysis runs; "" for any other state.
  function analysisStatusLabel(state, mode){
    const current=String(state||"");
    if(!ACTIVE_ANALYSIS_STATES.includes(current)) return "";
    if(current==="OBTENIENDO_CONVERSACIONES") return  tr("Buscando tus conversaciones en Amazon…");
    return mode==="update"?tr("Actualización en curso…"):tr("Análisis en curso…");
  }
  // Words for the user when an analysis or an update ends.
  function analysisFinishedLabel(state, mode){
    const update=mode==="update";
    if(state==="COMPLETADO_CON_REVISAR") return update?tr("Actualización finalizada con revisiones"):tr("Análisis finalizado con revisiones");
    return update?tr("Actualización completada"):tr("Análisis completado");
  }

  // --- Video Intelligence display helpers (pure; shared by every Amazon page) ---

  function formatMoney(value){
    if(value==null || value==="") return "—";
    const n=Number(value);
    return Number.isFinite(n)?`$${n.toFixed(2)}`:"—";
  }

  // Compact lower bound for an estimated monthly revenue (bought bracket × price).
  // Always rounds DOWN: "+" means "at least", so $4,998 is "$4.9K+", never "$5K+".
  function formatRevenueFloor(value){
    const n=Number(value);
    if(value==null || !Number.isFinite(n) || n<=0) return "—";
    const compact=(amount,unit,big)=>{
      const scaled=big?Math.floor(amount/unit):Math.floor(amount/unit*10)/10;
      return String(scaled).replace(/\.0$/,"");
    };
    if(n>=1000000) return `≈ $${compact(n,1000000,n>=10000000)}M+`;
    if(n>=1000) return `≈ $${compact(n,1000,n>=100000)}K+`;
    return `≈ $${Math.floor(n)}+`;
  }

  // Monthly revenue estimate: only when Amazon showed both the bought bracket and a price.
  function estimateMonthlyRevenue(price, bought){
    const p=Number(price), b=Number(bought);
    if(price==null || bought==null || !Number.isFinite(p) || !Number.isFinite(b) || p<=0 || b<=0) return null;
    return p*b;
  }

  // --- Onsite commission (videos and Storefront are "Onsite Content") ---------
  // Amazon only returns the STANDARD (offsite) rate of a product, without its
  // category. Sales from content on Amazon pay the ONSITE rate (Associates
  // Central, "Onsite Commission Income", Table A, checked 2026-11-03). Several
  // categories share a standard rate but not an onsite rate, so the product's top
  // breadcrumb narrows it down; when it still is ambiguous a range is returned.
  const normCategory=s=>String(s||"").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g,"");
  const ONSITE_RULES={
    // standard % → [crumb rules], fallback [min,max]
    10:{rules:[],fallback:[4,4]},
    5:{rules:[],fallback:[1.25,1.25]},
    4.5:{rules:[[/libros|books/,0.5,0.5]],fallback:[1.25,1.25]},
    4:{rules:[[/dispositivos amazon|amazon devices|kindle|fire tv|fire tablet/,0.5,1]],fallback:[1,1]},
    3:{rules:[
      [/hogar y cocina|home ?(&|and) ?kitchen|muebles|furniture|animales|mascotas|pet supplies|patio|cesped|jardin|lawn|garden/,3,3],
      [/juguetes|toys|bebe|baby/,0.5,0.5],
      [/belleza|beauty|instrumentos musicales|musical instruments|industrial|cientific|scientific/,2,2],
      [/electronica|electronics/,1,1],
      [/deportes|sports|aire libre|outdoors/,0.75,1.25],
      [/herramientas|mejoras del hogar|tools|home improvement/,1.75,3]
    ],fallback:[0.5,3]},
    2.5:{rules:[],fallback:[0.5,0.5]},
    2:{rules:[],fallback:[0.5,0.5]},
    1:{rules:[[/salud|health/,1.25,1.25],[/alimentos|comestibles|grocery|videojuegos|video games/,0.5,0.5]],fallback:[0.5,1.25]},
    0:{rules:[],fallback:[0,0]}
  };

  // standardPercent: e.g. 3 for 3 %. crumbs: product breadcrumbs (top first).
  function onsiteRateRange(standardPercent, crumbs){
    if(standardPercent==null || standardPercent==="") return null;
    const std=Math.round(Number(standardPercent)*100)/100;
    const entry=ONSITE_RULES[std];
    if(!Number.isFinite(std) || !entry) return null;
    const top=normCategory(Array.isArray(crumbs)?crumbs[0]:"");
    for(const [re,min,max] of entry.rules) if(top && re.test(top)) return {min,max,exact:min===max};
    const [min,max]=entry.fallback;
    return {min,max,exact:min===max};
  }

  // In English: "40.5%"; in Spanish: "40,5 %".
  const english=()=>root.MilaI18n?.getLanguage?.()==="en";
  function formatPercentEs(n){
    const v=Math.round(Number(n)*100)/100;
    return english()?`${v}%`:`${String(v).replace(".",",")} %`;
  }

  // "$0.70 onsite (1 %) · $7.70 con campaña" or a range when the rate is ambiguous.
  function formatOnsiteCommission({price,standardPercent,crumbs,campaignPercent}={}){
    const p=Number(price);
    if(price==null || price==="" || !Number.isFinite(p) || p<=0) return "—";
    const range=onsiteRateRange(standardPercent,crumbs);
    if(!range) return "—";
    const extra=Number(campaignPercent)>0?Number(campaignPercent):0;
    const amount=(rate)=>formatMoney(p*rate/100);
    const money=(a,b)=>a===b?amount(a):`${amount(a)}–${amount(b)}`;
    const pct=range.exact?formatPercentEs(range.min):`${english()?String(range.min):String(range.min).replace(".",",")}–${formatPercentEs(range.max)}`;
    let text=`${money(range.min,range.max)} onsite (${pct})`;
    if(extra>0) text+=tr(" · {money} con campaña",{money:money(range.min+extra,range.max+extra)});
    return text;
  }

  // «Tarifa real» next to SiteStripe's rate (owner's request 2026-11-29): SiteStripe shows the
  // Associates (standard) rate; videos and the storefront earn the onsite (influencer) rate.
  // Both per sale at today's price, and with the campaign (accepted, or the best one open).
  // campaignPercent goes on top of each rate, as in formatOnsiteCommission. null = no price/rate.
  function realRateBreakdown({price,standardPercent,crumbs,campaignPercent,campaignAccepted}={}){
    const p=Number(price), std=Number(standardPercent);
    if(price==null||price===""||!Number.isFinite(p)||p<=0||standardPercent==null||standardPercent===""||!Number.isFinite(std)||std<=0) return null;
    const cut=n=>Math.round(p*n)/100; // dollars for a percent
    const c=Number(campaignPercent)>0?Number(campaignPercent):0;
    const range=onsiteRateRange(std,crumbs);
    return {
      price:p,
      associates:{percent:std,amount:cut(std)},
      influencer:range?{min:range.min,max:range.max,exact:range.exact,amountMin:cut(range.min),amountMax:cut(range.max)}:null,
      campaign:c?{percent:c,accepted:!!campaignAccepted,associatesAmount:cut(std+c),
        influencerMin:range?cut(range.min+c):null,influencerMax:range?cut(range.max+c):null}:null
    };
  }

  // Why a video position could not be verified (shown under "No verificado").
  function placementUnverifiedReason(p){
    if(!p) return "";
    if(p.error) return String(p.error);
    const galleryKnown=p.topUnknown!==true && p.topTotal!=null;
    const carouselKnown=p.carouselTotal!=null;
    if(!galleryKnown && !carouselKnown) return  tr("Amazon no devolvió la galería ni el carrusel del producto");
    if(!galleryKnown) return  tr("Amazon no devolvió la galería principal del producto");
    if(!carouselKnown) return  tr("Amazon no devolvió el carrusel del producto");
    return "";
  }

  // --- Video placement (phase 3) ------------------------------------------------
  // Verified on a live product page (2026-11-02): the gallery and the carousel list
  // the brand's own video first with a different id format
  // (amzn1.ive.seller.video.<hex>), and Amazon reorders creator videos on every
  // request. Positions therefore count the brand video and are a snapshot.
  const CREATOR_VIDEO_RE=/^amzn1\.vse\.video\.[a-f0-9]{32}$/i;
  const BRAND_VIDEO_RE=/^amzn1\.ive\.seller\.video\.[a-f0-9]{32}$/i;
  function isCreatorVideoId(id){ return CREATOR_VIDEO_RE.test(String(id||"")); }
  function isBrandVideoId(id){ return BRAND_VIDEO_RE.test(String(id||"")); }
  function isProductVideoId(id){ return isCreatorVideoId(id) || isBrandVideoId(id); }

  // Gallery: HTML returned by Amazon's related-videos component → ordered video ids.
  function parseRelatedVideosHtml(html){
    const ids=[];
    const cardRe=/<li\b[^>]*class="[^"]*vse-video-card[^"]*"[^>]*>([\s\S]*?)<\/li>/gi;
    let match;
    while((match=cardRe.exec(String(html||"")))){
      const id=(match[1].match(/data-aci-content-id="([^"]+)"/i)||[])[1];
      if(isProductVideoId(id) && !ids.includes(id)) ids.push(id);
    }
    return ids;
  }

  // Every card of the related-videos HTML with who made it: type is seller (brand),
  // influencer or customer; name drops Amazon's "💎 Top Creator 💎" mark, kept in top.
  function parseRelatedVideoCards(html){
    const h=String(html||""), starts=[...h.matchAll(/<li\b[^>]*vse-video-card/gi)].map(m=>m.index), out=[];
    starts.forEach((at,i)=>{
      const chunk=h.slice(at,starts[i+1]??h.length);
      const attr=n=>((chunk.match(new RegExp(`data-${n}="([^"]*)"`,"i"))||[])[1]||"");
      const id=attr("aci-content-id"), raw=attr("vendor-name").replace(/&amp;/g,"&");
      if(id) out.push({id,type:attr("creator-type").toLowerCase(),name:raw.replace(/💎|Top Creator/gi,"").replace(/\s+/g," ").trim(),top:/Top Creator/i.test(raw)});
    });
    return out;
  }
  // Cards merged from several requests (+ the page carousel) → what the product card shows.
  function summarizeVideoPool(cards,{carousel=[],complete=false}={}){
    const videos=new Set(),names=new Set(),tops=new Set(),brand=new Set(),customer=new Set();
    for(const c of cards||[]){
      const type=c?.type||(isCreatorVideoId(c?.id)?"influencer":"");
      if(type==="influencer"){ videos.add(c.id); const n=String(c.name||"").toLowerCase(); if(n){ names.add(n); if(c.top) tops.add(n); } }
      else if(type==="seller") brand.add(c.id);
      else if(type==="customer") customer.add(c.id);
    }
    for(const id of carousel||[]) if(isCreatorVideoId(id)) videos.add(id);
    return {influencers:names.size||videos.size,videos:videos.size,topCreators:tops.size,brandVideos:brand.size,customerVideos:customer.size,complete:!!complete};
  }
  // Best Sellers Rank text of the product details → the most specific rank (the last one).
  function parseBestSellersRank(text){
    const t=String(text||"").replace(/\s+/g," ");
    let last=null;
    for(const m of t.matchAll(/(?:#|n[º°]\s?)([\d][\d,.]*)\s+(?:in|en)\s+(.+?)(?=\s*\(|\s*#\d|\s*n[º°]\s?\d|$)/gi)){
      const rank=Number(m[1].replace(/[,.]/g,""));
      if(rank>0) last={rank,category:m[2].trim()};
    }
    return last;
  }

  // Carousel: video ids embedded in the product page, in page order.
  function extractCarouselIds(html){
    const ids=[];
    for(const m of String(html||"").matchAll(/"aciContentId"\s*:\s*"([^"]+)"/gi)){
      if(isProductVideoId(m[1]) && !ids.includes(m[1])) ids.push(m[1]);
    }
    return ids;
  }

  // Titles of the creator videos on the product page (public, for the AI comparison, owner 2026-12-04).
  // Each video object has "aciContentId" and then its own "title" (checked live 2026-12-04).
  function extractVideoTitles(html){
    const h=String(html||""), out={}, ms=[...h.matchAll(/"aciContentId"\s*:\s*"([^"]+)"/gi)];
    ms.forEach((m,i)=>{
      const end=Math.min(i+1<ms.length?ms[i+1].index:h.length,m.index+2500);
      const t=(h.slice(m.index,end).match(/"title"\s*:\s*"((?:[^"\\]|\\.){3,200})"/)||[])[1];
      if(t&&isCreatorVideoId(m[1])&&!out[m[1]]) out[m[1]]=t.replace(/\\(.)/g,"$1").replace(/\s+/g," ").trim();
    });
    return out;
  }

  // Amazon shows a random part of a product's videos on every load (checked live 2026-11-23:
  // 7 of 9 in the gallery, 12 of 27 in the carousel), so one look can miss a video that is
  // there. Look up to `max` times, joining what appears; stop as soon as `aci` shows up or
  // after `quietStop` looks in a row bring nobody new. A failed look after the first ends it.
  async function sampleVideoIds(fetchIds,{aci=null,max=4,quietStop=2}={}){
    const ids=[]; let checks=0, quiet=0;
    while(checks<max){
      let found;
      try{ found=await fetchIds(checks); }catch(error){ if(!checks) throw error; break; }
      checks++;
      let added=0;
      for(const id of found||[]) if(!ids.includes(id)){ ids.push(id); added++; }
      if(aci&&ids.includes(aci)) break;
      quiet=added?0:quiet+1;
      if(quiet>=quietStop) break;
    }
    return {ids,checks};
  }

  // 📊 How often a video shows (owner's request 2026-11-27): some videos show on almost every visit,
  // others only now and then, and «it showed once» hid that. Each look at the product page adds
  // {at, gc, gh, cc, ch}: gallery and carousel requests made and whether the video was in one
  // (0/1: a look stops when it appears). Requests until the first appearance estimate the rate
  // without bias (hits / requests). Kept 30 days, at most 60 looks per video and product.
  const PRESENCE_DAYS=30;
  function presenceAdd(list,sample,now=Date.now()){
    const keep=(Array.isArray(list)?list:[]).filter(s=>s&&now-Number(s.at)<PRESENCE_DAYS*864e5);
    const n=v=>Math.max(0,Math.min(40,Math.round(Number(v)||0)));
    // A normal look stops when the video appears (hits 0/1); «Revisar a fondo» counts every request.
    const hit=(h,c)=>Math.min(c,h===true?1:n(h));
    const s={at:now,gc:n(sample?.gc),cc:n(sample?.cc)}; s.gh=hit(sample?.gh,s.gc); s.ch=hit(sample?.ch,s.cc);
    if(s.gc||s.cc) keep.push(s);
    return keep.slice(-60);
  }
  // → {looks, rate (0–1, per visit: gallery or carousel), outOf10, level: strong|intermittent|weak|few}
  function presenceStats(list,now=Date.now()){
    const looks=(Array.isArray(list)?list:[]).filter(s=>s&&now-Number(s.at)<PRESENCE_DAYS*864e5);
    const sum=k=>looks.reduce((t,s)=>t+(Number(s[k])||0),0);
    const gc=sum("gc"),gh=sum("gh"),cc=sum("cc"),ch=sum("ch");
    const pg=gc?gh/gc:0, pc=cc?ch/cc:0;
    const rate=gc||cc?1-(1-pg)*(1-pc):null;
    const level=looks.length<3||rate==null?"few":rate>=0.6?"strong":rate>=0.3?"intermittent":"weak";
    return {looks:looks.length,rate,outOf10:rate==null?null:Math.round(rate*10),level};
  }

  // Before and after she changed the title or the cover (owner's requests 2026-11-27 and 2026-11-30):
  // what Mila.Desk saw in her video list, the date it first saw a change and, per change, how often
  // the video showed before (snap) and, once she changes it again, how often it showed after (result).
  // presence: the looks per «aci|asin» (presenceAdd). → new log {aci: {title, cover, changedAt, before, changes}}.
  const CHANGE_TEST_DAYS=7, CHANGE_HISTORY=6;
  const coverId=url=>(String(url||"").match(/\/images\/I\/([A-Za-z0-9+%-]{6,60})/)||[])[1]||"";
  const statsSnap=st=>({outOf10:st.outOf10,level:st.level,looks:st.looks});
  function videoLooks(presence,aci){
    const out=[];
    for(const [k,l] of Object.entries(isPlainObject(presence)?presence:{})) if(k.startsWith(aci+"|")&&Array.isArray(l)) out.push(...l);
    return out;
  }
  function titleLogUpdate(log,videos,now=Date.now(),presence=null){
    const out={...(isPlainObject(log)?log:{})};
    for(const v of videos||[]){
      const title=String(v?.title||"").trim().slice(0,300), aci=String(v?.aci||""), cover=coverId(v?.thumb);
      // Her tagged products (owner, 2026-12-06): adding a color also goes through Amazon's review.
      const asins=Array.isArray(v?.asins)?[...new Set(v.asins.map(String))].sort().join(","):null;
      if(!aci||!title) continue;
      const old=out[aci];
      if(!old){ out[aci]={title,...(cover?{cover}:{}),...(asins!=null?{asins}:{}),changedAt:null}; continue; }
      const changes=Array.isArray(old.changes)?[...old.changes]:old.changedAt?[{at:old.changedAt,kind:"title",fromTitle:old.before||""}]:[];
      const titleChanged=old.title!==title, coverChanged=!!(old.cover&&cover&&old.cover!==cover), asinsChanged=old.asins!=null&&asins!=null&&old.asins!==asins;
      if(!titleChanged&&!coverChanged&&!asinsChanged){ if((cover&&!old.cover)||(asins!=null&&old.asins==null)) out[aci]={...old,...(cover&&!old.cover?{cover}:{}),...(asins!=null&&old.asins==null?{asins}:{})}; continue; }
      const looks=videoLooks(presence,aci), last=changes.at(-1);
      if(last&&!last.result) changes[changes.length-1]={...last,result:statsSnap(presenceStats(looks.filter(s=>Number(s.at)>=Number(last.at)),now))};
      const kind=asinsChanged?(titleChanged||coverChanged?"several":"asins"):titleChanged&&coverChanged?"both":titleChanged?"title":"cover";
      changes.push({at:now,kind,fromTitle:titleChanged?old.title.slice(0,120):"",
        snap:statsSnap(presenceStats(looks.filter(s=>Number(s.at)<now),now))});
      out[aci]={title,cover:cover||old.cover,...(asins!=null?{asins}:{}),changedAt:now,before:titleChanged?old.title.slice(0,120):old.before,changes:changes.slice(-CHANGE_HISTORY)};
    }
    return out;
  }
  // Two copies of the log (two computers): per video, the one that saw the latest change wins.
  function mergeTitleLog(local,cloud){
    const last=e=>Math.max(Number(e?.changedAt)||0,...(Array.isArray(e?.changes)?e.changes.map(c=>Number(c?.at)||0):[0]));
    return keepNewest(newerPerKey(local,cloud,last),1000,last);
  }
  // Two copies of the looks: joined per video and product, without repeating a look.
  function mergePresence(local,cloud,now=Date.now()){
    const out={...(isPlainObject(cloud)?cloud:{})};
    for(const [k,l] of Object.entries(isPlainObject(local)?local:{})){
      const seen=new Set(), all=[...(Array.isArray(out[k])?out[k]:[]),...(Array.isArray(l)?l:[])]
        .filter(s=>s&&now-Number(s.at)<PRESENCE_DAYS*864e5).sort((a,b)=>a.at-b.at)
        .filter(s=>{ const id=JSON.stringify(s); if(seen.has(id)) return false; seen.add(id); return true; });
      out[k]=all.slice(-60);
    }
    return keepNewest(out,400,l=>Number(l?.at?.(-1)?.at)||0);
  }
  // Looks before and after a date → {before, after} stats («few» when there are not enough).
  function presenceSplit(list,at,now=Date.now()){
    const l=Array.isArray(list)?list:[];
    return {before:presenceStats(l.filter(s=>Number(s.at)<at),now),after:presenceStats(l.filter(s=>Number(s.at)>=at),now)};
  }
  const shortDay=at=>new Date(at).toLocaleDateString(root.MilaI18n?.locale?.()||"es-DO",{day:"numeric",month:"long"});
  const changeWhat=kind=>({title:tr("el título"),cover:tr("la portada"),both:tr("el título y la portada"),asins:tr("los productos (ASIN)"),several:tr("el video")}[kind]||tr("el título"));
  // Enough looks since Amazon showed the change to give the final result (owner, 2026-12-06): 5 looks
  // over at least 2 days, or 7 days at most.
  const CHANGE_MIN_LOOKS=5, CHANGE_MIN_DAYS=2;
  const outOf=st=>!st||st.level==="few"||st.outOf10==null?null:Number(st.outOf10);
  // 🩺 Did her last change work? (owner's request 2026-11-30): for 7 days the change is «en prueba»
  // (Amazon reviews it and needs a few days to show it again); then before vs after, and what to try next.
  function videoChangeStatus(entry,looks,now=Date.now()){
    const ch=Array.isArray(entry?.changes)&&entry.changes.length?entry.changes.at(-1):entry?.changedAt?{at:entry.changedAt,kind:"title",fromTitle:entry.before||""}:null;
    if(!ch) return null;
    const at=Number(ch.at), until=at+CHANGE_TEST_DAYS*864e5, what=changeWhat(ch.kind), l=Array.isArray(looks)?looks:[];
    const before=ch.snap||statsSnap(presenceStats(l.filter(s=>Number(s.at)<at),now)), after=statsSnap(presenceStats(l.filter(s=>Number(s.at)>=at),now));
    const base={kind:ch.kind,at,until,fromTitle:ch.fromTitle||"",before,after};
    const b=outOf(before), a=outOf(after);
    // The change counts from when Mila.Desk saw it in her list: that is when Amazon approved it.
    // The result is shown live and is final once there are enough looks (owner, 2026-12-06).
    const enough=after.looks>=CHANGE_MIN_LOOKS&&now-at>=CHANGE_MIN_DAYS*864e5;
    const hits=l.filter(s=>Number(s.at)>=at&&((Number(s.gh)||0)+(Number(s.ch)||0))>0).length;
    // Only the products changed (e.g. one that no longer sold was removed) and the video already showed
    // well and still shows: nothing to wait for, it is healthy now (owner, 2026-12-09).
    if(ch.kind==="asins"&&before?.level==="strong"&&hits>0)
      return {...base,phase:"done",verdict:"better",text:tr("Cambiaste los productos (ASIN) el {date} y el video se sigue mostrando: antes salía {b} de cada 10 visitas y desde el cambio salió en {h} de {n} revisiones. Está sano: no hace falta esperar.",{date:shortDay(at),b,h:hits,n:after.looks})};
    if(now<until&&!enough){
      const live=!after.looks?tr("Todavía no hay revisiones desde entonces: pulsa «Revisar mis videos» más tarde.")
        :hits?tr("Ya se está mostrando: salió en {h} de {n} revisiones desde el cambio.",{h:hits,n:after.looks})+(b!=null?" "+tr("Antes salía {b} de cada 10 visitas.",{b}):"")
        :tr("Todavía no ha salido en {n} revisiones desde el cambio.",{n:after.looks});
      return {...base,phase:"testing",verdict:"testing",text:tr("Amazon aprobó tu cambio de {what} el {date}.",{what,date:shortDay(at)})+" "+live+" "+tr("El resultado final estará listo cuando haya más revisiones (a más tardar el {until}). Mientras tanto, no lo cambies otra vez.",{until:shortDay(until)})};
    }
    const next={title:tr("Para probar otra vez, cambia ahora la portada y deja el título."),cover:tr("Para probar otra vez, cambia ahora el título y deja la portada."),
      both:tr("Para probar otra vez, usa una portada donde el producto se vea claro y un título que diga qué es y para quién.")}[ch.kind]||"";
    let verdict, text;
    if(a==null){ verdict="unknown"; text=tr("Ya pasaron 7 días desde que cambiaste {what}, pero hay pocas revisiones desde entonces. Toca «Revisar a fondo» para saber si funcionó.",{what}); }
    else if(b!=null&&b-a>=2){ verdict="worse"; text=tr("Desde que cambiaste {what} sale menos: antes {b} de cada 10 visitas, ahora {a}.",{what,a,b})+" "+(ch.fromTitle?tr("Puedes volver al título anterior: «{old}».",{old:ch.fromTitle}):tr("Puedes volver a la portada anterior o probar otra.")); }
    else if(after.level==="strong"){ verdict="better"; text=b!=null&&a>b?tr("El cambio de {what} funcionó: antes salía {b} de cada 10 visitas, ahora {a}. Déjalo así.",{what,a,b}):tr("Desde que cambiaste {what} sale {a} de cada 10 visitas: está bien, déjalo así.",{what,a}); }
    else if(b!=null&&a-b>=2){ verdict="better"; text=tr("El cambio de {what} ayudó: antes salía {b} de cada 10 visitas, ahora {a}.",{what,a,b})+" "+next; }
    else { verdict="same"; text=tr("Cambiaste {what} y sigue saliendo poco: {a} de cada 10 visitas.",{what,a})+" "+next; }
    return {...base,phase:"done",verdict,text};
  }
  // Earlier changes of a video, one line: «el título, 27 de noviembre (mejoró) · …».
  function videoChangeHistory(entry){
    const list=Array.isArray(entry?.changes)?entry.changes.slice(0,-1):[];
    if(!list.length) return "";
    const word=c=>{ const b=outOf(c.snap), a=outOf(c.result); if(a==null) return tr("sin datos");
      return b!=null&&a-b>=2?tr("mejoró"):b!=null&&b-a>=2?tr("empeoró"):c.result.level==="strong"?tr("salía bien"):tr("sin cambio"); };
    return tr("Cambios anteriores: {list}.",{list:list.map(c=>`${changeWhat(c.kind)}, ${shortDay(Number(c.at))} (${word(c)})`).join(" · ")});
  }
  // Videos whose result is ready this week (test over less than 7 days ago), for the notices.
  function videoChangesReady(log,now=Date.now()){
    return Object.values(isPlainObject(log)?log:{}).filter(e=>{
      const at=Number(Array.isArray(e?.changes)&&e.changes.length?e.changes.at(-1).at:e?.changedAt)||0, until=at+CHANGE_TEST_DAYS*864e5;
      return at&&now>=until&&now-until<7*864e5;
    }).length;
  }
  function presenceText(st){
    if(!st) return "";
    const looks=tr(Number(st.looks)===1?"{n} revisión":"{n} revisiones",{n:st.looks});
    if(st.level==="few") return tr("Pocos datos para saber cuántas veces sale ({looks} en 30 días).",{looks});
    const name={strong:tr("se mantiene"),intermittent:tr("sale a ratos"),weak:tr("sale poco")}[st.level];
    return tr("Sale en {n} de cada 10 visitas: {name} ({looks} en 30 días).",{n:st.outOf10,name,looks});
  }

  // gallery: ordered ids or null when Amazon did not return the gallery.
  function computeVideoPlacement({aci,gallery,carousel,galleryChecks=1,carouselChecks=1}={}){
    const galleryKnown=Array.isArray(gallery);
    const g=galleryKnown?gallery:[];
    const c=Array.isArray(carousel)?carousel:[];
    const topAt=aci?g.indexOf(aci):-1, carAt=aci?c.indexOf(aci):-1;
    const top=topAt>=0, bottom=carAt>=0;
    return {
      position:!galleryKnown?"UNKNOWN":top&&bottom?"BOTH":top?"TOP":bottom?"BOTTOM":"NEITHER",
      topIndex:top?topAt+1:null, topTotal:galleryKnown?g.length:null, topUnknown:!galleryKnown,
      topBrandCount:galleryKnown?g.filter(isBrandVideoId).length:null,
      carouselIndex:bottom?carAt+1:null, carouselTotal:c.length,
      carouselBrandCount:c.filter(isBrandVideoId).length,
      galleryChecks:galleryKnown?galleryChecks:0, carouselChecks
    };
  }

  // "¿Vale la pena grabar?" on the product page (beta tester Marling's request, 2026-11-16):
  // monthly sales + influencers who already have a video + an open campaign → one verdict.
  // Only people count (owner, 2026-11-17: competition is who earns commission, not videos);
  // complete=false: the sampling still found new people, so the count reads "or more".
  function recordAdvice({bought,influencers,complete=true,hasCampaign}={}){
    const b=bought==null||bought===""?null:Number(bought), v=influencers==null?null:Number(influencers);
    const demand=!Number.isFinite(b)?"unknown":b>=500?"high":b>=100?"mid":"low";
    const competition=!Number.isFinite(v)?"unknown":v<=3?"low":v<=10?"mid":"high";
    let tone="maybe";
    if((demand==="high"&&competition!=="high")||(demand==="mid"&&competition==="low")||(hasCampaign&&(demand==="high"||demand==="mid"))) tone="good";
    else if((demand==="low"&&!hasCampaign)||((demand==="unknown"||demand==="low")&&competition==="high")) tone="bad";
    const d={high:tr("Se vende bien"),mid:tr("Se vende algo"),low:tr("Se vende poco"),unknown:tr("Amazon no muestra sus ventas")}[demand];
    const c={low:tr("hay pocos videos de creadores"),mid:tr("ya hay varios videos de creadores"),high:tr("ya hay muchos videos de creadores"),unknown:tr("no se pudieron contar los videos")}[competition];
    const more=!complete;
    return {tone,demand,competition,
      title:{good:tr("Buena opción para grabar"),maybe:tr("Puede funcionar"),bad:tr("Mejor busca otro producto")}[tone],
      why:tr("{a} y {b}.",{a:d,b:c})+(hasCampaign?" "+tr("Tiene campaña disponible: ganas un extra."):""),
      demandLabel:{high:tr("BUENAS"),mid:tr("MEDIAS"),low:tr("BAJAS"),unknown:tr("SIN DATO")}[demand],
      competitionLabel:{low:tr("POCA COMPETENCIA"),mid:tr("COMPETENCIA MEDIA"),high:tr("MUCHA COMPETENCIA"),unknown:tr("SIN DATO")}[competition],
      videosText:v==null||!Number.isFinite(v)?"—":more?tr("{n} o más",{n:v}):String(v)};
  }

  // 🔥 «¿Vale la pena grabar?» (owner's request 2026-11-22): a 1–10 score from what Mila.Desk
  // knows (monthly sales Amazon shows, creator videos already there, open campaign, whether
  // the creator owns it or already has a video). A guide, not an Amazon number.
  function recordScore({bought=null,influencers=null,campaignPercent=0,haveIt=false,hasVideo=false}={}){
    const b=bought==null||bought===""?NaN:Number(bought), v=influencers==null||influencers===""?NaN:Number(influencers), c=Number(campaignPercent)||0;
    let s=1; const why=[];
    if(!Number.isFinite(b)){ s+=1.5; why.push(tr("Amazon no muestra sus ventas")); }
    else if(b>=1000){ s+=4; why.push(tr("se vende mucho")); } else if(b>=500){ s+=3; why.push(tr("se vende bien")); }
    else if(b>=100){ s+=2; why.push(tr("se vende algo")); } else { s+=.5; why.push(tr("se vende poco")); }
    if(!Number.isFinite(v)){ s+=1; } else if(v<=3){ s+=3; why.push(tr("casi no tiene videos de creadores")); }
    else if(v<=10){ s+=2; why.push(tr("tiene algunos videos de creadores")); } else if(v<=20){ s+=1; why.push(tr("ya tiene muchos videos")); }
    else why.push(tr("ya tiene demasiados videos"));
    if(c>=10){ s+=2; why.push(tr("campaña de +{pct} %",{pct:c})); } else if(c>0){ s+=1; why.push(tr("campaña de +{pct} %",{pct:c})); }
    if(haveIt){ s+=1; why.push(tr("ya lo tienes en casa")); }
    if(hasVideo){ s-=3; why.push(tr("ya tienes un video de este producto")); }
    const score=Math.max(1,Math.min(10,Math.round(s)));
    return {score,tone:score>=7?"good":score>=4?"maybe":"bad",why};
  }

  // Second line under the placement badge (option A). The brand video is counted in
  // the numbers but not mentioned (owner found it redundant, 25.6.1); only the
  // rotation warning remains, and only when the video is listed.
  function placementContextNote(p){
    if(!p) return "";
    const listed=Number(p.topIndex)>0 || Number(p.carouselIndex)>0;
    return listed ? tr("El orden de los creadores rota") : "";
  }

  // --- Video Intelligence engine (phase 4: Mila.Desk's own design) -------------

  // Request pacing by reservation: every caller books the next free slot
  // synchronously, so concurrent callers never share a slot and need no queue.
  function createPacer([minGapMs,maxGapMs],{now=()=>Date.now(),random=Math.random}={}){
    let nextFreeAt=0;
    return {
      reserve(){
        const start=Math.max(now(),nextFreeAt);
        nextFreeAt=start+minGapMs+random()*(maxGapMs-minGapMs);
        return Math.max(0,start-now());
      }
    };
  }

  // Which pacing class an Amazon URL belongs to.
  function amazonRequestClass(url){
    const m=String(url||"").match(/^https?:\/\/([^/?#]+)([^?#]*)/i);
    const host=(m?.[1]||"").toLowerCase(), path=m?.[2]||"/";
    if(host==="data.amazon.com" || path.startsWith("/connect/api/")) return "api";
    if(path.startsWith("/vap/ew/subcomponent/") || path.startsWith("/creators/links/render/")) return "component";
    return "page";
  }

  // Generic token pagination. fetchPage(pageNumber, token) → {items, nextToken}.
  // A failure on page 1 is thrown; a later one ends the walk and is reported.
  async function walkTokenPages(fetchPage,{maxPages=20}={}){
    const items=[]; let token=null, pages=0, partialError=null;
    while(pages<maxPages){
      let page;
      try{ page=await fetchPage(pages+1,token); }
      catch(error){ if(pages===0) throw error; partialError=error; break; }
      pages++;
      const batch=Array.isArray(page?.items)?page.items:[];
      items.push(...batch);
      token=page?.nextToken||null;
      if(!token || !batch.length) break;
    }
    return {items,pages,partialError};
  }

  const asinList=list=>Array.isArray(list)?list.filter(a=>/^[A-Z0-9]{10}$/.test(String(a))):[];
  const epochOrNull=v=>Number(v)||null;

  // One accepted Creator Connections campaign (collaboration/search row).
  function toJoinedCampaign(ad,creatorId){
    if(!ad?.campaignId) return null;
    const id=String(ad.campaignId);
    return {
      campaignId:id,
      adId:String(ad.adId||ad.adDetails?.adId||ad.adDetailsWithCampaignInfo?.adDetails?.adId||id),
      status:ad.adStatus||"",
      campaignStatus:ad.campaignStatus||ad.campaignDetails?.campaignStatus||"",
      brand:ad.brandName||"", name:ad.campaignName||"",
      ratePercent:Number(ad.commissionPercentage)||0, creatorId,
      asins:asinList(ad.campaignAsins),
      start:epochOrNull(ad.startDateTimeInEpochMills),
      end:epochOrNull(ad.actualEndDateTimeInEpochMills||ad.scheduledEndDateTimeInEpochMills),
      // Content the creator submitted (25.45.0): 0 is Amazon's «Contenido no enviado aún»
      // (seen on the owner's account 2026-11-12); null when Amazon did not say.
      contentCount:Array.isArray(ad.creatorContentDetails)?ad.creatorContentDetails.length:null
    };
  }

  function uniqueBy(list,keyOf){
    const seen=new Set(), out=[];
    for(const item of list||[]){ const k=item&&keyOf(item); if(!k || seen.has(k)) continue; seen.add(k); out.push(item); }
    return out;
  }

  // campaign/search response → flat rows (grouped or not by brand).
  function campaignSearchRows(raw){
    const groups=raw?.responses?.[0]?.campaignsByBrand;
    if(!groups || typeof groups!=="object") return [];
    return Object.values(groups).flatMap(g=>Array.isArray(g)?g:Object.values(g||{}));
  }

  // Pay per click of one ASIN (Creator Connections «Sponsored Products», spcc/search): dollars per
  // click and remaining budget, or null when Amazon does not pay this product by the click.
  function clickPayFromSearch(raw,asin){
    const list=[raw,raw?.responses?.[0]].map(r=>r?.asinInfoList||r?.results||r?.products).find(Array.isArray)||[];
    const row=list.find(r=>String(r?.asin||"").toUpperCase()===asin), perClick=Number(row?.expectedRevenuePerClick);
    if(!row) return null;
    const budget=String(row.budgetAvailabilityScore||"").toUpperCase();
    return {perClick:perClick>0?perClick:null,budget:["HIGH","MEDIUM","LOW"].includes(budget)?budget:""};
  }

  // Open opportunities for one ASIN: still recruiting and not already joined.
  function toOpenOpportunities(rows,asin,joinedIds=new Set()){
    const out=[];
    for(const c of rows||[]){
      const asins=asinList(c?.campaignAsins);
      if(!c?.campaignId || !asins.includes(asin)) continue;
      const accepted=Number(c.numberOfCreatorsAccepted), required=Number(c.numberOfCreatorsRequired);
      const full=!!c.fullyClaimed || (required>0 && accepted>=required);
      if(full || joinedIds.has(String(c.campaignId))) continue;
      out.push({
        campaignId:String(c.campaignId), brand:c.brandName||"", name:c.campaignName||"",
        ratePercent:Number(c.commissionPercentage)||0, status:c.campaignStatus||"",
        start:epochOrNull(c.startDateTimeInEpochMills),
        end:epochOrNull(c.actualEndDateTimeInEpochMills||c.scheduledEndDateTimeInEpochMills),
        accepted, required, fullyClaimed:!!c.fullyClaimed, providingSample:!!c.providingSample, asins
      });
    }
    return out;
  }

  // «Aceptar» (25.44.0, owner's request 2026-11-12): what Amazon's own page sends to
  // /connect/api/campaign/accept, seen on 2026-11-11 — {campaignId, campaignType} plus
  // campaignQualifier for BOUNTY_BOARD campaigns. Built only from Amazon's fresh search row
  // for the product, and only while the campaign is open, has spots and includes it.
  function campaignAcceptBody(rows,campaignId,asin,joinedIds=new Set()){
    const id=String(campaignId||"");
    const c=(rows||[]).find(r=>String(r?.campaignId||"")===id);
    if(!c) return {error:"gone"};
    if(joinedIds.has(id)) return {error:"joined"};
    if(!asinList(c.campaignAsins).includes(asin)) return {error:"asin"};
    const accepted=Number(c.numberOfCreatorsAccepted), required=Number(c.numberOfCreatorsRequired);
    if(c.fullyClaimed || (required>0 && accepted>=required)) return {error:"full"};
    if(c.campaignType!=="BOUNTY_BOARD" || !/^[A-Z_]{1,40}$/.test(String(c.campaignQualifier||""))) return {error:"type"};
    return {body:{campaignId:id,campaignType:"BOUNTY_BOARD",campaignQualifier:String(c.campaignQualifier)}};
  }

  function campaignLifecycle(c,now){
    const ended=!!(c?.end && c.end<now);
    const delivering=(c?.status==="DELIVERING" || c?.campaignStatus==="DELIVERING") && (!c.start || c.start<=now) && !ended;
    return {ended,delivering};
  }

  // Joined campaigns relevant to a product, best first: exact ASIN, then a
  // sibling variation, then same brand named in the title (unconfirmed). Inside a
  // group: currently delivering, then not ended, then higher commission.
  function matchJoinedCampaigns({ads,asin,siblings=[],productTitle="",now=Date.now()}){
    const family=new Set(siblings||[]);
    const compact=v=>String(v||"").toLowerCase().replace(/[^a-z0-9]/g,"");
    const title=compact(productTitle);
    const kindOf=ad=>{
      if(ad.asins.includes(asin)) return {match:"asin",tier:0};
      const sibling=ad.asins.find(a=>family.has(a));
      if(sibling) return {match:"variation",tier:1,matchedAsin:sibling};
      const brand=compact(ad.brand);
      if(title && brand.length>=3 && title.includes(brand)) return {match:"brand",tier:2,unsure:true};
      return null;
    };
    const scored=[];
    for(const ad of ads||[]){
      const kind=kindOf(ad); if(!kind) continue;
      const life=campaignLifecycle(ad,now);
      scored.push({ad,kind,live:life.delivering?2:life.ended?0:1});
    }
    scored.sort((x,y)=>x.kind.tier-y.kind.tier || y.live-x.live || (y.ad.ratePercent||0)-(x.ad.ratePercent||0));
    return scored.map(({ad,kind})=>{
      const {tier,...rest}=kind;
      return {...ad,...rest};
    });
  }

  // 🔎 Marks on Amazon search results (owner, 2026-12-11; idea seen in Oink, our own code).
  // Discount from the tile itself: the crossed-out price and the coupon text (no extra request).
  function searchTileDeal(listPrice,price,couponText){
    const lp=Number(listPrice), p=Number(price), txt=String(couponText||"");
    const off=lp>0&&p>0&&p<lp?Math.round(100*(1-p/lp)):0;
    const pct=txt.match(/(\d{1,2})\s*%/), usd=txt.match(/\$\s?(\d+(?:\.\d{1,2})?)/);
    return {off:off>=1&&off<100?off:0, coupon:pct?pct[1]+" %":usd?"$"+usd[1]:""};
  }
  // One product's mark: its best open campaign or the one already accepted, pay per click, and
  // whether the creator already talked with that brand (labelOf: brand name → outreachLabel kind).
  function searchMark({asin,open,ads,pay,labelOf,now=Date.now()}){
    const mine=(ads||[]).filter(ad=>Array.isArray(ad?.asins)&&ad.asins.includes(asin)&&!campaignLifecycle(ad,now).ended)
      .sort((a,b)=>(b.ratePercent||0)-(a.ratePercent||0))[0];
    const best=(open||[]).slice().sort((a,b)=>(b.ratePercent||0)-(a.ratePercent||0))[0];
    const campaign=mine?{rate:Number(mine.ratePercent)||0,accepted:true,brand:mine.brand||""}
      :best?{rate:Number(best.ratePercent)||0,accepted:false,brand:best.brand||"",count:(open||[]).length}:null;
    const brands=[...new Set([mine?.brand,...(open||[]).map(c=>c.brand)].filter(Boolean))];
    const kinds=labelOf?brands.map(b=>labelOf(b)).filter(k=>k&&k!=="new"):[];
    const order=["collab","replied","sent","wrote"];
    const talked=kinds.sort((a,b)=>order.indexOf(a)-order.indexOf(b))[0]||"";
    return {asin,campaign,pay:pay&&(pay.perClick||pay.budget)?{perClick:pay.perClick||null,accepted:!!pay.accepted}:null,talked,checked:open!=null};
  }
  // Filters of the bar above the results; a product not checked yet stays visible.
  function searchMarkShown(mark,deal,f={}){
    if(!mark) return true;
    if(f.campaign&&!mark.campaign) return false;
    if(f.pay&&!mark.pay) return false;
    if(f.discount&&!(deal?.off||deal?.coupon)) return false;
    if(f.hideTalked&&mark.talked) return false;
    return true;
  }

  // Decide the campaign shown for a product. Sources, in order of trust:
  // the joined-campaign list, then Earning Insights' accepted campaigns (used when
  // the list has no verified match and is stale or only matched by brand, or when
  // the list could not be read at all).
  function chooseProductCampaign({matches=[],earningCampaigns=[],joinedListAgeMs=Infinity,joinedError=null,siblings=[],creatorId=null,asin,now=Date.now()}){
    const acceptedEarning=(earningCampaigns||[]).filter(c=>c?.accepted);
    const fromEarning=(ei,source)=>({
      campaignId:ei.campaignId, adId:null, brand:ei.brand, name:"", accepted:true,
      ratePercent:Number(ei.rate)*100, end:ei.end, asins:[asin], match:"asin",
      status:"ACCEPTED", campaignStatus:"", source, linkVerified:false,
      state:ei.end && ei.end<now?"ENDED":"JOINED"
    });
    if(joinedError){
      const list=acceptedEarning.map(ei=>fromEarning(ei,"earning-insights-fallback"));
      return {campaign:list[0]?{...list[0],creatorId:null}:null,campaignMatches:list,relatedCampaign:null};
    }
    const verified=matches.filter(m=>m.match==="asin" || m.match==="variation");
    if(verified.length){
      const best=verified[0], life=campaignLifecycle(best,now);
      const campaign={campaignId:best.campaignId,adId:best.adId||best.campaignId,creatorId,
        brand:best.brand,name:best.name,accepted:true,state:life.ended?"ENDED":life.delivering?"DELIVERING":"JOINED",
        ratePercent:best.ratePercent,start:best.start,end:best.end,adStatus:best.status,campaignStatus:best.campaignStatus,
        match:best.match,source:"joined-campaign-list",linkVerified:true};
      const variant=matches.find(m=>m.match==="variation");
      const relatedCampaign=variant?{asin:variant.asins.find(a=>(siblings||[]).includes(a))||null,brand:variant.brand,
        campaignId:variant.campaignId,ratePercent:variant.ratePercent,end:variant.end,state:"OTHER_VARIANT",adId:variant.adId}:null;
      return {campaign,campaignMatches:matches,relatedCampaign};
    }
    const brandOnly=matches.some(m=>m.match==="brand");
    if((brandOnly || joinedListAgeMs>60*60*1000) && acceptedEarning.length){
      const confirmed=acceptedEarning.map(ei=>matches.find(m=>m.campaignId===ei.campaignId)||fromEarning(ei,"earning-insights-confirmed"));
      const first=confirmed[0];
      const campaign={...first,creatorId:first.creatorId||null,accepted:true,
        state:first.end && first.end<now?"ENDED":"JOINED",source:first.source||"earning-insights-confirmed"};
      const rest=matches.filter(m=>!confirmed.some(c=>c.campaignId===m.campaignId));
      return {campaign,campaignMatches:[...confirmed,...rest],relatedCampaign:null};
    }
    return {campaign:null,campaignMatches:matches,relatedCampaign:null};
  }

  // "N bought in past month" badges (search results), several languages.
  const BOUGHT_PHRASES=[
    "bought\\s+in\\s+(?:the\\s+)?past\\s+month",
    "comprad\\w*\\s+el\\s+mes\\s+pasado",
    "mal\\s+im\\s+letzten\\s+monat\\s+gekauft",
    "achet\\w*\\s+au\\s+cours\\s+du\\s+mois\\s+dernier",
    "acquistat\\w*\\s+nel\\s+mese\\s+scorso",
    "compras?\\s+no\\s+m[eê]s\\s+passado"
  ];
  const BOUGHT_RE=new RegExp(`(\\d[\\d.,]*)\\s*([km])?\\s*\\+?\\s*(?:${BOUGHT_PHRASES.join("|")})`,"i");
  function parseBoughtBadge(text){
    const m=String(text||"").replace(/ /g," ").replace(/\s+/g," ").match(BOUGHT_RE);
    if(!m) return null;
    const raw=m[1];
    const decimalComma=raw.includes(",") && !raw.includes(".") && /,\d{1,2}$/.test(raw);
    const n=Number(decimalComma?raw.replace(",","."):raw.replace(/,/g,""));
    if(!Number.isFinite(n) || n<=0) return null;
    const unit=(m[2]||"").toLowerCase();
    return Math.round(n*(unit==="k"?1000:unit==="m"?1000000:1));
  }

  function formatBoughtLabel(n){
    const v=Number(n);
    if(!Number.isFinite(v) || v<=0) return "";
    if(v>=1000000) return `${+(v/1000000).toFixed(1)}M+`;
    if(v>=1000) return `${+(v/1000).toFixed(1)}K+`;
    return `${v}+`;
  }

  // Demand seen on search tiles: within 3 days the highest observation wins,
  // so a tile without a badge (or a lower bracket) never erases a better one.
  function mergeDemandObservation(previous,observed,now=Date.now()){
    const keepMs=3*24*60*60*1000;
    if(previous?.bought!=null && now-Number(previous.savedAt)<keepMs && Number(previous.bought)>Number(observed.bought)){
      return {value:{bought:Number(previous.bought),boughtText:previous.boughtText||formatBoughtLabel(previous.bought)},stored:false};
    }
    const bought=Number(observed.bought);
    return {value:{bought,boughtText:observed.boughtText||formatBoughtLabel(bought)},stored:true};
  }

  // --- Price history (phase 2a: observed prices kept in this browser) ---------
  // Only prices actually seen on Amazon are stored; nothing is interpolated.
  const PRICE_KEEP_MS=60*24*60*60*1000;
  const PRICE_SAME_GAP_MS=6*60*60*1000;   // same price: at most one record per 6 h
  const PRICE_CHANGE_GAP_MS=30*60*1000;   // changed price: at most one record per 30 min
  const PRICE_MAX_OBS=120;
  // Video Intelligence caches in this browser that nothing will read again: price
  // histories with no price seen in 60 days, demand badges older than 7 days and any
  // other dated entry older than 14 days (all of them expire much sooner). Entries
  // without a date and keys outside "milaVi:" are never touched.
  function staleViCacheKeys(entries,now=Date.now()){
    const DAY=86400000, out=[];
    for(const [key,value] of Object.entries(entries||{})){
      if(!key.startsWith("milaVi:") || !value || typeof value!=="object") continue;
      if(key.startsWith("milaVi:price:")){
        if(!Array.isArray(value.obs)) continue;
        const latest=value.obs.reduce((max,o)=>Math.max(max,Number(o?.t)||0),0);
        if(now-latest>PRICE_KEEP_MS) out.push(key);
        continue;
      }
      const saved=Number(value.savedAt)||0;
      if(!saved) continue;
      if(now-saved>(key.startsWith("milaVi:bought:")?7:14)*DAY) out.push(key);
    }
    return out;
  }
  const MONTHS_ES=["ene","feb","mar","abr","may","jun","jul","ago","sep","oct","nov","dic"];
  const MONTHS_EN=["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];

  // "$1,234.56", "US$29.99", "29,99 €" → number. Amazon prices carry two decimals;
  // any other group after the last separator is a thousands separator.
  function parseAmazonPrice(text){
    const cleaned=String(text||"").replace(/[^\d.,]/g,"");
    if(!cleaned) return null;
    const last=Math.max(cleaned.lastIndexOf("."),cleaned.lastIndexOf(","));
    let n;
    if(last<0 || cleaned.length-last-1!==2) n=Number(cleaned.replace(/[.,]/g,""));
    else n=Number(cleaned.slice(0,last).replace(/[.,]/g,"")+"."+cleaned.slice(last+1));
    return Number.isFinite(n) && n>0 && n<1000000 ? Math.round(n*100)/100 : null;
  }

  // Returns {history, changed}. Old records (> 60 days) are dropped on every write.
  function addPriceObservation(history, {price,at,source}={}, now=Date.now()){
    const kept=(Array.isArray(history?.obs)?history.obs:[])
      .filter(o=>Number(o?.p)>0 && Number(o?.t)>0 && now-Number(o.t)<=PRICE_KEEP_MS);
    const pruned=kept.length!==(Array.isArray(history?.obs)?history.obs.length:0);
    const p=Math.round(Number(price)*100)/100;
    const t=Number(at)||now;
    const unchanged={history:pruned?{obs:kept}:history,changed:pruned};
    if(!(p>0) || p>=1000000 || t>now+60000) return unchanged;
    const last=kept[kept.length-1];
    if(last){
      const gap=t-Number(last.t);
      if(gap<0) return unchanged;
      if(Number(last.p)===p && gap<PRICE_SAME_GAP_MS) return unchanged;
      if(Number(last.p)!==p && gap<PRICE_CHANGE_GAP_MS) return unchanged;
    }
    const obs=[...kept,{p,t,s:String(source||"").slice(0,20)}].slice(-PRICE_MAX_OBS);
    return {history:{obs},changed:true};
  }

  function summarizePriceHistory(history, now=Date.now(), days=30){
    const cut=now-days*24*60*60*1000;
    const list=(Array.isArray(history?.obs)?history.obs:[])
      .filter(o=>Number(o?.p)>0 && Number(o?.t)>=cut && Number(o.t)<=now+60000)
      .sort((a,b)=>a.t-b.t);
    if(!list.length) return {state:"none",count:0};
    const prices=list.map(o=>Number(o.p));
    const since=Number(list[0].t);
    const spanDays=(now-since)/(24*60*60*1000);
    return {
      state:list.length<2 || spanDays<2 ? "building" : "ready",
      count:list.length,since,
      min:Math.min(...prices),max:Math.max(...prices),last:prices[prices.length-1]
    };
  }

  function formatShortDateEs(ms){
    const d=new Date(ms);
    if(!Number.isFinite(d.getTime())) return "";
    return english()?`${MONTHS_EN[d.getMonth()]} ${d.getDate()}`:`${d.getDate()} ${MONTHS_ES[d.getMonth()]}`;
  }

  function formatPriceHistory(summary){
    if(!summary || summary.state==="none" || !summary.count) return  tr("Sin registros todavía");
    const n=summary.count, since=formatShortDateEs(summary.since);
    const records=tr(n===1?"{n} registro desde el {since}":"{n} registros desde el {since}",{n,since});
    if(summary.state==="building") return tr("En construcción · {records} · se completa con cada visita",{records});
    if(summary.min===summary.max) return tr("Estable en {price} · {records}",{price:formatMoney(summary.min),records});
    return tr("Mín. {min} · Máx. {max} · {records}",{min:formatMoney(summary.min),max:formatMoney(summary.max),records});
  }

  // Campaign Radar (Creator Connections). One Amazon campaign row → the numbers the
  // radar shows. Budgets may arrive as a number or as {amount}.
  const amountOf=v=>{ if(v&&typeof v==="object") v=v.amount??v.value; if(v==null||v==="") return null; const n=Number(v); return Number.isFinite(n)?n:null; };
  function toRadarRow(c){
    if(!c || typeof c!=="object" || c.campaignId==null || c.campaignId==="") return null;
    const num=v=>{ if(v==null||v==="") return null; const n=Number(v); return Number.isFinite(n)?n:null; };
    return {
      campaignId:String(c.campaignId), name:String(c.campaignName||""), brand:String(c.brandName||""),
      start:epochOrNull(c.startDateTimeInEpochMills),
      end:epochOrNull(c.actualEndDateTimeInEpochMills||c.scheduledEndDateTimeInEpochMills),
      accepted:num(c.numberOfCreatorsAccepted), required:num(c.numberOfCreatorsRequired), fullyClaimed:c.fullyClaimed==null?null:!!c.fullyClaimed,
      ratePercent:num(c.commissionPercentage), sample:c.providingSample==null?null:!!c.providingSample,
      budgetLeft:amountOf(c.remainingBudget), budgetTotal:amountOf(c.totalBudget), asins:asinList(c.campaignAsins)
    };
  }
  // Every campaign row inside a JSON reply Amazon sent to the page, wherever it sits.
  function extractRadarRows(json,limit=2000){
    const out=[], stack=[[json,0]];
    while(stack.length && out.length<limit){
      const [node,depth]=stack.pop();
      if(!node || typeof node!=="object" || depth>10) continue;
      if(Array.isArray(node)){ for(const item of node) stack.push([item,depth+1]); continue; }
      if(node.campaignId!=null && ("numberOfCreatorsRequired" in node || "fullyClaimed" in node)){
        const row=toRadarRow(node); if(row) out.push(row); continue;
      }
      for(const value of Object.values(node)) if(value && typeof value==="object") stack.push([value,depth+1]);
    }
    return out;
  }
  // Two replies about the same campaign: the newer one wins, but a field it does not
  // carry (null, or an empty ASIN list) never erases what was already known.
  function mergeRadarRow(known,next){
    if(!known) return next||null;
    if(!next) return known;
    const out={...known};
    for(const [k,v] of Object.entries(next)) if(v!=null && v!=="" && !(Array.isArray(v)&&!v.length)) out[k]=v;
    return out;
  }
  // Commission and budget as Amazon prints them on the campaign detail page
  // ("Tarifa por comisión 40%", "Presupuesto de campaña $50,000.00",
  // "Restante del presupuesto $50,000.00"); used when its replies lacked them.
  function radarFromDetailText(text){
    const t=String(text||"");
    const money=re=>{ const m=t.match(re); if(!m) return null; const n=Number(m[1].replace(/,/g,"")); return Number.isFinite(n)?n:null; };
    const rate=t.match(/(?:Tarifa por comisi[oó]n|Commission rate)\s*:?\s*(\d+(?:[.,]\d+)?)\s*%/i);
    return {
      ratePercent:rate?Number(rate[1].replace(",",".")):null,
      budgetTotal:money(/(?:Presupuesto de (?:la )?campa[nñ]a|Campaign budget)\s*:?\s*(?:US)?\$\s*([\d,]+(?:\.\d+)?)/i),
      budgetLeft:money(/(?:Restante del presupuesto|Presupuesto restante|Remaining budget)\s*:?\s*(?:US)?\$\s*([\d,]+(?:\.\d+)?)/i)
    };
  }
  // Short budget for the radar's narrow cells: "$5,000", "$950.50", "$250K", "$1.2M".
  function formatBudgetShort(value){
    const n=Number(value);
    if(value==null || value==="" || !Number.isFinite(n)) return "—";
    if(Math.abs(n)>=100000){
      const [div,suffix]=Math.abs(n)>=1e6?[1e6,"M"]:[1e3,"K"];
      return `$${String(Math.floor(n/div*10)/10).replace(/\.0$/,"")}${suffix}`;
    }
    // Whole dollars from $1,000 up, rounded down (never shows more budget than left).
    if(Number.isInteger(n) || Math.abs(n)>=1000) return "$"+Math.floor(n).toLocaleString("en-US");
    return "$"+n.toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2});
  }
  // Brand names compared loosely: "ANNESBURG", "Annesburg " and "Annes-burg" match.
  const normalizeBrand=name=>String(name||"").normalize("NFKD").replace(/[̀-ͯ]/g,"").toLowerCase().replace(/[^\p{L}\p{N}]+/gu,"");


  // Which tab can open a chat: only Creator Connections pages draw Amazon's Messages
  // drawer. The tab of the last analysis comes first, but only if it is still there.
  // Labels Amazon shows in the Messages list that are not brand names, in Spanish and
  // English (seen on the real page 2026-11-09: "6 hours ago", "Yesterday", "2 days ago",
  // "11/03/2026"). A brand name never matches these whole-text patterns.
  const LIST_MARKERS=new Set(["mensajes","final de la lista","fin del historial de chat","enviar mensaje",
    "messages","end of list","end of chat history","send message"]);
  function isConversationListMarker(text){
    const t=String(text||"").trim();
    if(!t) return true;
    if(LIST_MARKERS.has(t.toLowerCase())) return true;
    if(/^(ahora|hoy|ayer|anteayer|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)$/i.test(t)) return true;
    if(/^(just now|today|yesterday|monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/i.test(t)) return true;
    if(/^hace\s+(?:\d+|un|una)\s+(segundos?|minutos?|horas?|d[ií]as?|semanas?|mes|meses|a[nñ]os?)$/i.test(t)) return true;
    if(/^(?:\d+|an?)\s+(seconds?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?)\s+ago$/i.test(t)) return true;
    if(/^\d{1,2}:\d{2}(?::\d{2})?\s*(AM|PM|a\.\s?m\.|p\.\s?m\.)?$/i.test(t)) return true;
    if(/^\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4}$/.test(t)) return true;
    return false;
  }
  function isCreatorConnectionsUrl(url){
    return /^https:\/\/affiliate-program\.amazon\.com\/p\/connect(?:[/?#]|$)/i.test(String(url||""));
  }
  function pickConversationTab(tabs,preferredTabId){
    const usable=(tabs||[]).filter(t=>t?.id&&isCreatorConnectionsUrl(t.url));
    return usable.find(t=>t.id===preferredTabId)||usable.find(t=>t.active)||usable[0]||null;
  }

  // Collaborations ← accepted campaigns (owner's request, 25.23.0). The list of
  // campaigns the creator joined (toJoinedCampaign) is matched to each brand in
  // Collaborations; each campaign becomes one link (one per product).
  const PENDING_CAMPAIGN_STATUSES=new Set(["PENDING_CREATOR_ACTION"]);
  // "✕ Cancelar análisis" (owner's request, 2026-11-10): the state to go back to,
  // from the snapshot the service worker took when the run started. Results and the
  // last summary come back as they were; a run that never had a finished state shows
  // "LISTO". Without a snapshot, the results are left as they are.
  const ANALYSIS_SNAPSHOT_KEYS=["acaResultados","acaResultadosUserId","acaHasAnalyzed","acaEstadoProceso","acaProcesadas","acaTotalEsperado","acaModoAnalisis","acaConversacionesDetectadas","acaSinCambios"];
  function cancelledAnalysisState(previous,nowIso){
    const p=previous&&typeof previous==="object"?previous:{};
    const state=String(p.acaEstadoProceso||"");
    const out={
      acaEstadoProceso:state&&!ACTIVE_ANALYSIS_STATES.includes(state)?state:"LISTO",
      acaHasAnalyzed:!!p.acaHasAnalyzed,
      acaProcesadas:Number(p.acaProcesadas)||0,
      acaTotalEsperado:Number(p.acaTotalEsperado)||0,
      acaConversacionesDetectadas:Number(p.acaConversacionesDetectadas)||0,
      acaSinCambios:Number(p.acaSinCambios)||0,
      acaError:null,acaUltimaMarca:"",acaAnalisisCanceladoAt:nowIso,acaUltimoGuardado:nowIso
    };
    if(p.acaModoAnalisis) out.acaModoAnalisis=p.acaModoAnalisis;
    if(p.acaResultados&&typeof p.acaResultados==="object") out.acaResultados=p.acaResultados;
    return out;
  }
  // On/off switches for what Mila.Desk draws on Amazon (Configuración → Funciones en
  // Amazon, owner's request 2026-11-10). Saved in this browser as milaFeatures; a
  // missing or unknown value means on. Turning one off removes the panel, never data.
  const FEATURE_SWITCHES=["savedMessages","chatCollab","chatListMark","chatListStage","radarCards","radarDetail","viManage","viStorefront","viProduct","salesButton","confirmFullAnalysis","workNotice","sounds","toolbar","chatLinks","chatTranslate","viSearch","coverMaker"];
  // Links and ASINs in Creator Connections chat messages become clickable (owner's request
  // 2026-12-03): pieces of one text, {text} or {text, href}. Only http(s) links (www. gets
  // https://); an ASIN alone (B0 + 8 letters or digits) opens its Amazon product page. Final
  // punctuation stays outside the link. The text itself never changes.
  function chatLinkParts(text){
    const s=String(text??""), out=[];
    const re=/\b(?:https?:\/\/|www\.)[^\s<>"]+|\bB0[A-Z0-9]{8}\b/g;
    let last=0, m;
    while((m=re.exec(s))){
      let raw=m[0], href="";
      if(/^B0/.test(raw)) href="https://www.amazon.com/dp/"+raw;
      else{
        raw=raw.replace(/[.,;:!?)\]}'»”]+$/,"");
        if(!raw) continue;
        const url=/^www\./i.test(raw)?"https://"+raw:raw;
        if(/^https?:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+(?:[:/?#]|$)/i.test(url)) href=url;
        re.lastIndex=m.index+raw.length;
      }
      if(!href) continue;
      if(m.index>last) out.push({text:s.slice(last,m.index)});
      out.push({text:raw,href});
      last=m.index+raw.length;
    }
    if(last<s.length) out.push({text:s.slice(last)});
    return out;
  }
  // Brands that ask for an email or a form instead of the chat (owner's request 2026-12-03).
  // Returns the cleaned values ("" when empty) and which one is not valid.
  function collabContact(email, form, whatsapp){
    const e=String(email??"").trim().slice(0,200);
    let f=String(form??"").trim();
    if(/^www\./i.test(f)) f="https://"+f;
    const badEmail=!!e&&!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(e);
    const badForm=!!f&&(f.length>1000||!/^https?:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+(?:[:/?#]\S*)?$/i.test(f));
    // WhatsApp (2026-12-05): the number with its country code, kept as "+" and digits (wa.me/<digits>).
    const w=String(whatsapp??"").trim(), digits=w.replace(/[\s().-]/g,"").replace(/^\+/,"");
    const badWhatsapp=!!w&&!/^\d{7,15}$/.test(digits);
    return {email:badEmail?"":e,form:badForm?"":f,whatsapp:w&&!badWhatsapp?"+"+digits:"",badEmail,badForm,badWhatsapp};
  }
  // «Traducir» in the chat only translates into Spanish, so with Mila.Desk in English it starts off
  // (owner, 2026-12-05); a choice she made in Configuración always wins. lang: "es" or "en".
  function normalizeFeatures(raw,lang){
    const out={};
    for(const key of FEATURE_SWITCHES) out[key]=!(raw&&typeof raw==="object"&&raw[key]===false);
    if(!(raw&&typeof raw==="object"&&typeof raw.chatTranslate==="boolean")) out.chatTranslate=lang!=="en";
    return out;
  }
  // 🌐 Traducir (owner, 2026-12-05): each brand message's translation is kept in this browser, per
  // account, so opening it again costs nothing. Key: a short hash of the message text; the newest
  // TRANSLATION_CACHE_MAX are kept.
  const TRANSLATION_CACHE_MAX=500, TRANSLATE_MAX_CHARS=4000;
  // A chat message's words without Amazon's sender name, time and «Informar» around them (owner 2026-12-06:
  // the translation came out with «Cacoy 10:47 PM … informar»). Removes the lines up to the time, if a time is
  // in the first 3 lines and some text is left after it.
  function chatMessageBody(text){
    let lines=String(text||'').split('\n').map(l=>l.trim()).filter(l=>l&&!/^(informar|report|traducir|translate)$/i.test(l));
    const t=lines.slice(0,3).findIndex(l=>l.length<80&&/\b\d{1,2}:\d{2}\s?(?:[AP]\.?\s?M\.?)?$/i.test(l));
    if(t>=0&&t+1<lines.length) lines=lines.slice(t+1);
    return lines.join('\n').replace(/\s+(informar|report)$/i,'').trim();
  }
  function translationKey(text){
    const s=String(text??"").replace(/\s+/g," ").trim();
    let h=0x811c9dc5;
    for(let i=0;i<s.length;i++){ h^=s.charCodeAt(i); h=Math.imul(h,0x01000193)>>>0; }
    return s.length+"-"+h.toString(36);
  }
  function translationCacheKeep(cache,key,text,now=Date.now()){
    const out={};
    const rows=Object.entries(cache&&typeof cache==="object"?cache:{})
      .filter(([k,v])=>k!==key&&v&&typeof v.t==="string")
      .sort((a,b)=>(Number(b[1].at)||0)-(Number(a[1].at)||0))
      .slice(0,TRANSLATION_CACHE_MAX-(key?1:0));
    for(const [k,v] of rows) out[k]={t:v.t,at:Number(v.at)||0};
    if(key&&text) out[key]={t:String(text).slice(0,TRANSLATE_MAX_CHARS*2),at:now};
    return out;
  }
  // Cover of one of the creator's videos (Amazon's mediaCentralUrl), only from Amazon's
  // image server and resized to 320 px high ("._SY320_" is Amazon's own resize suffix).
  function videoCoverUrl(url){
    const m=String(url||"").match(/^https:\/\/m\.media-amazon\.com\/images\/I\/([A-Za-z0-9+%-]{6,60})(?:\._[A-Za-z0-9_,]+_)?\.(jpe?g|png|webp)$/i);
    return m?`https://m.media-amazon.com/images/I/${m[1]}._SY320_.${m[2].toLowerCase()}`:"";
  }
  // --- ⬇ Descargar mis videos (owner's request 2026-11-17) -------------------
  // Amazon keeps each published video as HLS (3-second .ts pieces) on m.media-amazon.com;
  // the storefront list names its playlist. Only those addresses are accepted.
  const VIDEO_HLS_RE=/^https:\/\/m\.media-amazon\.com\/images\/S\/vse-vms-transcoding-artifact-[a-z0-9-]{2,40}\/[0-9a-f-]{36}\/[\w.-]{1,80}\.m3u8$/;
  function videoHlsFromHtml(html){
    const m=String(html||"").replace(/&quot;/g,'"').match(/https:\/\/m\.media-amazon\.com\/images\/S\/vse-vms-transcoding-artifact-[^"'\s<>]{2,200}?\.m3u8/);
    return m&&VIDEO_HLS_RE.test(m[0])?m[0]:"";
  }
  // Products and video file of each video in a storefront page (getItems?viewScope=Video),
  // added into byAci ({aci:{asins,hls}}). A video can appear in more than one block or page
  // (student's report 2026-11-18: a video with a product showed «Sin productos etiquetados»),
  // so later blocks add to what was found instead of replacing it.
  function storefrontVideoItems(html,byAci){
    const out=byAci||{};
    for(const block of String(html||"").split(/(?=<div[^>]+data-aci="amzn1\.vse\.video\.)/i)){
      const aci=(block.match(/data-aci="(amzn1\.vse\.video\.[a-f0-9]{32})"/i)||[])[1];
      if(!aci) continue;
      const prev=out[aci]||{asins:[],hls:""};
      out[aci]={asins:[...new Set([...prev.asins,...[...block.matchAll(/amzn1\.asin\.([A-Z0-9]{10})/g)].map(m=>m[1])])],hls:prev.hls||videoHlsFromHtml(block)};
    }
    return out;
  }
  // The best picture in a master playlist (largest resolution, then bandwidth), as a full
  // address in the same folder; "" when there is none.
  function hlsBestVariant(master,masterUrl){
    const lines=String(master||"").split(/\r?\n/).map(l=>l.trim());
    let best=null;
    for(let i=0;i<lines.length;i++){
      if(!lines[i].startsWith("#EXT-X-STREAM-INF:")) continue;
      const uri=lines[i+1]||"", res=(lines[i].match(/RESOLUTION=(\d+)x(\d+)/)||[]), bw=Number((lines[i].match(/[^-]BANDWIDTH=(\d+)/)||[])[1]||0);
      const px=(Number(res[1])||0)*(Number(res[2])||0);
      if(!/^[\w.-]{1,80}\.m3u8$/.test(uri)) continue;
      if(!best||px>best.px||(px===best.px&&bw>best.bw)) best={uri,px,bw};
    }
    return best?hlsSibling(masterUrl,best.uri):"";
  }
  // The .ts pieces of a media playlist, in order, as full addresses in the same folder.
  function hlsSegments(playlist,playlistUrl){
    return String(playlist||"").split(/\r?\n/).map(l=>l.trim()).filter(l=>l&&!l.startsWith("#")).filter(l=>/^[\w.-]{1,80}\.ts$/.test(l)).map(l=>hlsSibling(playlistUrl,l));
  }
  function hlsSibling(url,name){ const u=String(url||""); return VIDEO_HLS_RE.test(u)||/^https:\/\/m\.media-amazon\.com\/images\/S\/vse-vms-transcoding-artifact-/.test(u)?u.slice(0,u.lastIndexOf("/")+1)+name:""; }
  // A safe file name from the video's title.
  function videoFileName(title,aci){
    const base=String(title||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[^\w -]+/g," ").replace(/\s+/g," ").trim().slice(0,60).trim();
    return (base||"video-"+String(aci||"").slice(-8))+".mp4";
  }
  // --- 🩺 Hospital de videos (owner's request 2026-11-16) ---------------------
  // Mila.Desk's own rules. Signals: status, placement on each tagged product, cover
  // (pixels), title and how long people watch. Thresholds are estimates, not Amazon rules.
  // Color: red = Amazon isn't showing it; yellow = it shows, something to fix; green = fine.
  const HEALTH_BANNED=/(\$\s?\d|\d+\s?%\s?(?:off|de descuento)|\bdeals?\b|\bsale\b|\bcoupons?\b|\bdiscount|\bpromo|\bcode\b|\bblack friday|\bprime day|\bcyber monday|\bcheap|\bfree shipping|\bofertas?\b|\bdescuento|\bcup[oó]n|\brebaja|\bbarat[oa]s?\b|\benv[ií]o gratis|\bprecio)/i;
  const HEALTH_STOP=new Set("the and for with from your this that are its new set pack pcs piece pieces inch inches size color black white los las del una unos unas para con por que mas muy este esta mi tu su".split(" "));
  const healthWords=s=>String(s||"").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g,"").split(/[^a-z0-9]+/).filter(w=>w.length>2&&!HEALTH_STOP.has(w)&&!/^\d+$/.test(w));
  function videoDurationSecs(d){
    if(d==null||d==="") return null;
    if(typeof d==="number") return d>0?d:null;
    const p=String(d).split(":").map(Number);
    if(p.some(n=>!Number.isFinite(n))) return null;
    return p.reduce((a,b)=>a*60+b,0)||null;
  }
  // Cover numbers from RGBA pixels (already scaled down): brightness, contrast, color,
  // sharpness (variance of the Laplacian: blurry images have few fine edges), black bars.
  function videoCoverStats(px,w,h){
    const n=w*h;
    if(!n||!px||px.length<n*4) return null;
    const g=new Float32Array(n); let s=0,s2=0,sat=0;
    for(let i=0,j=0;j<n;i+=4,j++){
      const r=px[i],gr=px[i+1],b=px[i+2], L=0.299*r+0.587*gr+0.114*b;
      g[j]=L; s+=L; s2+=L*L;
      const mx=Math.max(r,gr,b); sat+=mx?(mx-Math.min(r,gr,b))/mx:0;
    }
    const mean=s/n;
    let ls=0,ls2=0,lc=0;
    for(let y=1;y<h-1;y++) for(let x=1;x<w-1;x++){ const k=y*w+x, v=4*g[k]-g[k-1]-g[k+1]-g[k-w]-g[k+w]; ls+=v; ls2+=v*v; lc++; }
    const flatDark=(x0,x1,y0,y1)=>{ let a=0,a2=0,c=0; for(let y=y0;y<y1;y++) for(let x=x0;x<x1;x++){ const v=g[y*w+x]; a+=v; a2+=v*v; c++; } const m=a/c; return c>0&&m<25&&Math.sqrt(Math.max(0,a2/c-m*m))<6; };
    const eh=Math.max(2,Math.round(h*.08)), ew=Math.max(2,Math.round(w*.08));
    return { ratio:w/h, lum:Math.round(mean), contrast:Math.round(Math.sqrt(Math.max(0,s2/n-mean*mean))), sat:Math.round(100*sat/n),
      sharp:lc?Math.round(ls2/lc-(ls/lc)**2):0,
      bars:(flatDark(0,w,0,eh)&&flatDark(0,w,h-eh,h))||(flatDark(0,ew,0,h)&&flatDark(w-ew,w,0,h)) };
  }
  // video: one row of the hospital list; placements: asin → placement (undefined = not checked
  // yet, null = could not check); cover: videoCoverStats(), {pending:true} or {error}.
  // Owner's rules (2026-11-22): a video works when it shows on the product page, in the gallery
  // above or the carousel below (many products have only the carousel). Its place in the list
  // rotates, so it does not count. Red is a video Amazon does not show anywhere. The only fix a
  // creator can make without uploading again is a new title or cover (confirmed by the owner),
  // so that is the advice; generic advice on the title, cover or start was removed.
  // cover is accepted for older callers and not used.
  // Dollar amounts («1,234.56 USD», as the admin shows them) in Dominican pesos at a rate (owner, 2026-12-12).
  function usdToDop(text,rate){
    const r=Number(rate);
    if(!(r>0)) return [];
    return [...String(text||"").matchAll(/(-?[\d,]+\.\d{2}) USD/g)].map(m=>({usd:m[0],
      dop:"RD$ "+(Number(m[1].replace(/,/g,""))*r).toLocaleString("es-DO",{minimumFractionDigits:2,maximumFractionDigits:2})}));
  }
  // 🎯 Which videos to check (owner, 2026-12-16). videos: Amazon's order, newest first. mode: all, new, old
  // (from the last one back; both up to count, 0 = no limit) or range (from–to, counted from 1). isDone
  // leaves out the ones already checked: «Seguir donde me quedé».
  function videoPick(videos,{mode="all",count=0,from=1,to=0}={},isDone=null){
    let list=[...(videos||[])];
    if(mode==="old") list.reverse();
    if(mode==="range"){ const a=Math.max(1,Math.floor(Math.min(from,to))), b=Math.floor(Math.max(from,to)); list=list.slice(a-1,b); }
    if(isDone) list=list.filter(v=>!isDone(v));
    return (mode==="new"||mode==="old")&&count>0?list.slice(0,count):list;
  }
  const PICK_FRESH_MS=7*864e5;
  function pickFresh(at,now=Date.now()){ return Number(at)>0&&now-at<PICK_FRESH_MS; }
  // The daily campaign check: half for the newest products and half moving on through the rest, day by day.
  function campaignWatchBlock(asins,max,next=0){
    if(asins.length<=max) return {asins:[...asins],next:0};
    const head=Math.floor(max/2), rest=asins.slice(head), at=next>0&&next<rest.length?Math.floor(next):0;
    const part=rest.slice(at,at+max-head);
    return {asins:[...asins.slice(0,head),...part],next:at+part.length<rest.length?at+part.length:0};
  }
  // Hospital «No revisar los sanos»: a healthy video whose every product was checked in the last 24 hours.
  function hospitalSkip({asins, pl, color, at, now}){
    return color==="green"&&Array.isArray(asins)&&asins.length>0&&!!pl&&asins.every(a=>pl[a]!=null)&&at>0&&now>=at&&now-at<24*3600e3;
  }
  // The first word Amazon doesn't allow in a title or cover (prices, offers, coupons…), or "".
  // Covers are English only (owner, 2026-12-16): words and signs English does not have.
  function spanishWord(text){ const m=String(text||"").replace(/[*\n]+/g," ").match(/\S*[ñ¿¡áíóú]\S*|(?<![\p{L}'])(?:el|las|una|que|qué|para|muy|esto|esta|este|cómo|así)(?![\p{L}'])/iu); return m?m[0].trim():""; }
  function bannedCoverWord(text){ const m=String(text||"").match(HEALTH_BANNED); return m?m[0].trim():""; }
  function videoHealth({video={},placements={},cover=null,now=Date.now()}={}){
    const items=[]; let red=false, waiting=false;
    // fix:"edit" marks advice whose remedy is changing the title or cover (the Hospital shows the button).
    const add=(area,level,text,fix)=>items.push(fix?{area,level,text,fix}:{area,level,text});
    const age=Number(video.created)>0?Math.max(0,Math.floor((now-Number(video.created))/864e5)):null;
    const state=String(video.state||"").toUpperCase();
    // Her last title or cover change (videoChangeStatus): while it is «en prueba» nothing asks her to change again.
    const change=Object.values(placements||{}).find(p=>p&&p.change&&typeof p.change==="object")?.change||video.change||null;
    const testing=change?.phase==="testing";
    const FIX=testing?tr("Ya hiciste un cambio: espera el resultado antes de cambiar otra cosa."):tr("Cambia la portada o el título: es lo que puedes cambiar en Amazon sin volver a subir el video, y Amazon vuelve a mostrarlo si mejora.");
    if(change) add("Cambios",change.verdict==="better"?"bien":change.verdict==="same"||change.verdict==="worse"?"leve":"nota",change.text);
    if(video.changeHistory) add("Cambios","nota",video.changeHistory);
    if(/^LIMITED/.test(state)){
      // Limited visibility (owner, 2026-12-11): published, but Amazon barely shows it. Not «no publicado».
      red=true;
      add("Estado","grave",(state.includes("PRICE")?tr("Amazon le limitó la visibilidad porque el video menciona un precio: casi no lo muestra."):tr("Amazon le limitó la visibilidad: está publicado, pero casi no lo muestra."))+" "+tr("Cambia el título o la portada, o graba otro video para este producto."),"edit");
    }else if(state&&state!=="LIVE"){
      red=true;
      const why=(video.rejection||[]).join(", ");
      add("Estado","grave",why?tr("Amazon no lo tiene publicado (estado: {state}). Motivo: {why}.",{state,why}):tr("Amazon no lo tiene publicado (estado: {state}).",{state}));
    }
    // No sound (owner, 2026-12-11): only a note, the color does not change; she decides whether to keep it.
    if(video.audio) add("Estado","nota",tr("Amazon le quitó el sonido a este video («{note}»). Míralo y decide si lo dejas o lo eliminas.",{note:String(video.audio).slice(0,160)}));
    if(video.improveReach) add("Estado","leve",tr("Amazon le puso la marca «Mejorar alcance».")+" "+FIX,testing?undefined:"edit");
    const title=String(video.title||"").trim(), banned=title.match(HEALTH_BANNED);
    if(banned) add("Título","leve",tr("El título dice «{word}»: Amazon no permite precios, ofertas, códigos ni promociones en el título; el video puede ser rechazado o quedar escondido.",{word:banned[0].trim()}),"edit");

    const asins=video.asins||[];
    if(!asins.length){ red=true; add("Ubicación","grave",tr("No tiene productos etiquetados: no puede salir en ninguna página de producto.")); }
    let placed=0, checked=0, gone=0; const missing=[];
    // A video that shows well on one of its products already works: a color Amazon shows less is
    // a note, not a reason to change the title or cover (owner, 2026-12-06: speaker, renewed extender).
    const worksElsewhere=asins.length>1&&asins.some(a=>{const l=placements[a]?.presence?.level; return placements[a]?.listed!==false&&(l==="strong"||l==="intermittent");});
    const OTHERS=tr("En los otros productos del video sí sale bien: no hace falta cambiar nada.");
    for(const asin of asins){
      // Each line about one product carries its ASIN, so the Hospital can link it (owner, 2026-12-06).
      const mark=items.length;
      try{
      const p=placements[asin];
      if(p===undefined){ waiting=true; continue; }
      if(!p) continue;
      const who=asins.length>1?asin+": ":"";
      // The product page is gone (the ASIN no longer exists): red at once (owner, 2026-12-06).
      if(p.listed===false){ gone++; add("Ubicación","grave",tr("{who}Amazon no encontró la página de este producto: puede que el ASIN ya no exista. Cambia el producto del video o elimínalo.",{who})); continue; }
      if(p.topIndex||p.carouselIndex){
        placed++; checked++;
        const st=p.presence;
        // Only «sale poco» asks for a change; «sale a ratos» is just shown (owner, 2026-12-06: no changes over one look).
        if(st&&st.level==="weak"&&worksElsewhere) add("Ubicación","nota",who+presenceText(st)+" "+OTHERS);
        else if(st&&st.level==="weak") add("Ubicación","leve",who+presenceText(st)+" "+(testing?FIX:tr("Un título o una portada mejores pueden ayudar a que salga más seguido.")),testing?undefined:"edit");
        // «Sale a ratos» goes in the same line as where it shows: one «Ubicación» per product (owner, 2026-12-09).
        const extra=(st&&["strong","few","intermittent"].includes(st.level)?" "+presenceText(st):"");
        add("Ubicación","bien",(p.topIndex&&p.carouselIndex?tr("{who}Se muestra en la galería de arriba y en el carrusel.",{who})
          :p.topIndex?tr("{who}Se muestra en la galería de arriba.",{who}):tr("{who}Se muestra en el carrusel de videos.",{who}))+extra);
      } else if(p.position==="NEITHER"){
        // Owner's rule (2026-12-06): a video that never showed is red at once; one that has shown in
        // the last 30 days, even rarely, is not red over one look (colors jumped between checks).
        const st=p.presence; checked++;
        if(!(st&&Number(st.rate)>0)) missing.push({asin,total:Number(p.carouselTotal)||0});
        else if(st.level==="strong"||st.level==="intermittent"){ placed++; add("Ubicación","nota",tr("{who}No salió en esta revisión, pero suele salir. {stats} No cambies nada por una sola revisión.",{who,stats:presenceText(st)})); }
        else if(worksElsewhere){ placed++; add("Ubicación","nota",tr("{who}No salió en esta revisión, pero ya ha salido antes. {stats}",{who,stats:presenceText(st)})+" "+OTHERS); }
        else {
          placed++;
          const weak=st.level==="weak";
          add("Ubicación","leve",tr("{who}No salió en esta revisión, pero ya ha salido antes. {stats}",{who,stats:presenceText(st)})+" "+(testing?FIX:weak?tr("Un título o una portada mejores pueden ayudar a que salga más seguido."):tr("Vuelve a revisar otro día antes de cambiar algo.")),weak&&!testing?"edit":undefined);
        }
      }
      } finally { for(let i=mark;i<items.length;i++) items[i].asin=asin; }
    }
    if(gone&&!placed) red=true;
    if(missing.length){
      const where=asins.length>1?tr("en {m} de {n} productos",{m:missing.length,n:asins.length}):tr("en la página del producto");
      if(age!=null&&age<7) add("Ubicación","leve",tr("Todavía no sale {where}: tiene {d} días y Amazon suele tardar unos días.",{where,d:age}));
      else {
        if(!placed) red=true;
        let text=tr("No se muestra {where}, ni en la galería ni en el carrusel.",{where});
        if(missing.every(m=>m.total>=10)) text+=" "+tr("Ese producto ya tiene 10 o más videos.");
        add("Ubicación",placed?"leve":"grave",text+" "+FIX);
      }
      if(missing.length===1) items[items.length-1].asin=missing[0].asin;
    }
    // Amazon's numbers, as facts.
    const views=video.views==null?null:Number(video.views);
    const pct=video.pctViewed==null||!Number.isFinite(Number(video.pctViewed))?null:Number(video.pctViewed);
    if(views!=null&&Number.isFinite(views)) add("Vistas","nota",pct!=null?tr("{views} vistas · en promedio ven el {pct} %.",{views,pct:Math.round(pct)}):tr("{views} vistas.",{views}));

    const count=l=>items.filter(i=>i.level===l).length;
    // Four states (owner, 2026-12-06): red = urgent, orange = something to change (title, cover:
    // the advice with fix:"edit"), yellow = under watch (nothing to change yet), green = fine.
    const color=red?"red":items.some(i=>i.fix==="edit")?"orange":count("grave")||count("leve")?"yellow":"green";
    const share=checked?placed/checked:1;
    const score=color==="red"?Math.round(29*share):color==="orange"?Math.round(30+24*share):color==="yellow"?Math.round(55+29*share):100;
    const ORDER={grave:0,leve:1,nota:2,bien:3};
    items.sort((a,b)=>ORDER[a.level]-ORDER[b.level]);
    return {color,score,items,waiting};
  }
  function acceptedCampaignUrl(c){
    if(!c?.campaignId) return "";
    const params=[["campaignId",c.campaignId],["adId",c.adId],["creatorId",c.creatorId]]
      .filter(([,v])=>v).map(([k,v])=>`${k}=${encodeURIComponent(String(v))}`);
    return "https://affiliate-program.amazon.com/p/connect/request?"+params.join("&");
  }
  function campaignIdFromUrl(url){
    const m=String(url||"").match(/^https:\/\/[^?#]+\?(?:[^#]*&)?campaignId=([^&#]+)/);
    if(!m) return "";
    try{ return decodeURIComponent(m[1]); }catch{ return ""; }
  }
  // Same brand when the normalized names are equal, or one starts with the other
  // ("Kinglucky" ↔ "KINGLUCKY Official") and the shorter one has 4+ characters.
  function sameBrand(a,b){
    const x=normalizeBrand(a), y=normalizeBrand(b);
    if(!x||!y) return false;
    if(x===y) return true;
    const [short,long]=x.length<=y.length?[x,y]:[y,x];
    return short.length>=4 && long.startsWith(short);
  }
  function acceptedCampaignsForBrand(brand,ads){
    return (ads||[]).filter(ad=>ad?.campaignId && !PENDING_CAMPAIGN_STATUSES.has(ad.status) && sameBrand(brand,ad.brand));
  }
  // «Campañas aceptadas» in a brand's chat (owner 2026-12-15): her accepted campaigns with that brand,
  // running first, then ended; plus the ones linked in Colaboraciones that Amazon no longer lists.
  function chatCampaignRows(brand,ads,linked,now=Date.now()){
    const links=new Map((linked||[]).map(c=>[campaignIdFromUrl(c?.url),c]).filter(([id,c])=>id&&/^https:\/\/affiliate-program\.amazon\.com\//.test(c.url)));
    const same=new Set(acceptedCampaignsForBrand(brand,ads).map(ad=>String(ad.campaignId)));
    const rows=uniqueBy((ads||[]).filter(ad=>ad&&(same.has(String(ad.campaignId))||links.has(String(ad.campaignId)))),ad=>String(ad.campaignId))
      .map(ad=>({campaignId:String(ad.campaignId),name:String(ad.name||""),asin:ad.asins?.[0]||"",ratePercent:Number(ad.ratePercent)||0,
        end:ad.end||null,state:campaignLifecycle(ad,now).ended?"ended":"active",url:acceptedCampaignUrl(ad)}));
    const known=new Set(rows.map(r=>r.campaignId));
    for(const [id,c] of links) if(!known.has(id)) rows.push({campaignId:id,name:String(c.name||""),asin:"",ratePercent:0,end:null,state:"linked",url:c.url});
    const ORDER={active:0,ended:1,linked:2};
    return rows.sort((a,b)=>(ORDER[a.state]-ORDER[b.state])||((b.end||0)-(a.end||0)));
  }
  // The same brand's campaigns she can still accept (not accepted, not full), higher % first.
  function chatOpenCampaignRows(brand,raw,mine=new Set(),creatorId=""){
    return campaignFilterRows(raw,mine).filter(c=>!c.joined&&!c.full&&sameBrand(brand,c.brand))
      .map(c=>({campaignId:c.campaignId,name:c.name,asin:c.asin,ratePercent:c.ratePercent,end:c.end,state:"open",free:c.free,
        url:acceptedCampaignUrl({campaignId:c.campaignId,adId:c.campaignId,creatorId})}))
      .sort((a,b)=>b.ratePercent-a.ratePercent);
  }
  const campaignLabel=ad=>String(ad?.name||"").replace(/\s+/g," ").trim().slice(0,80)||"Campaña";
  // Adds the brand's accepted campaigns that are not linked yet and that the user
  // did not remove before. Returns the new list and the campaign ids added.
  function mergeAcceptedCampaigns(existing,ads,dismissedIds,now=new Date().toISOString()){
    const list=Array.isArray(existing)?existing.slice():[];
    const linked=new Set(list.map(c=>campaignIdFromUrl(c?.url)).filter(Boolean));
    const dismissed=new Set((dismissedIds||[]).map(String));
    const added=[];
    for(const ad of ads||[]){
      const id=String(ad.campaignId);
      if(linked.has(id)||dismissed.has(id)) continue;
      // Default name «Campaña N»; the user can rename it (owner's decision, 25.23.1).
      list.push({url:acceptedCampaignUrl(ad),name:`Campaña ${list.length+1}`,createdAt:now});
      linked.add(id); added.push(id);
    }
    return {campaigns:list,added};
  }
  // Accepted campaigns not linked to any collaboration (for the manual picker).
  function unlinkedAcceptedCampaigns(collaborations,ads){
    const linked=new Set();
    for(const item of Object.values(collaborations||{})) for(const c of item?.campaigns||[]){ const id=campaignIdFromUrl(c?.url); if(id) linked.add(id); }
    return (ads||[]).filter(ad=>ad?.campaignId && !PENDING_CAMPAIGN_STATUSES.has(ad.status) && !linked.has(String(ad.campaignId)));
  }
  // Free Samples brands approved in Mila.Desk → a fast lookup by normalized name.
  function freeSampleBrandSet(rows){
    const set=new Set();
    for(const row of rows||[]){ const key=normalizeBrand(row?.brand_name); if(key) set.add(key); }
    return set;
  }
  // Free Samples: the Creator Connections search for a brand's campaigns. Built from
  // the brand name (no creatorId), so it opens with each user's own Amazon session.
  function freeSampleCampaignUrl(brand){
    const name=String(brand||"").trim().replace(/\s+/g," ");
    if(!name) return "";
    return `https://affiliate-program.amazon.com/p/connect/requests?status=opportunity&type=affiliate-plus&sortBy=commission_rate&keyword=${encodeURIComponent(name)}`;
  }
  // Amazon's Creator Connections categories (/connect/api/categories, read on
  // 2026-11-05). A number Amazon adds later is ignored until it is listed here.
  const SAMPLE_CATEGORIES=[
    [2335752011,"Celulares y Accesorios"],[16310101,"Comida Gourmet y Alimentos"],[16310091,"Industrial y Científico"],[3760911,"Belleza y Cuidado Personal"],
    [3760901,"Salud y Hogar"],[8098158011,"Servicios de Amazon para Hogar y Negocios"],[3375251,"Deportes y Actividades al Aire Libre"],[18981045011,"Amazon Luxury"],
    [10272111,"Todo lo demás"],[11091801,"Instrumentos Musicales"],[11260432011,"Productos Handmade"],[2350149011,"Apps y Juegos"],
    [13727921011,"Alexa Skills"],[5174,"CDs y Vinilo"],[172282,"Electrónica"],[4991425011,"Arte Coleccionable y Bellas Artes"],
    [468642,"Videojuegos"],[100235949011,"Códigos Digitales, Tokens y Vales"],[3561432011,"Tarjetas de Crédito y de Pago"],[599858,"Suscripciones a Revistas"],
    [10677469011,"Amazon Autos"],[2972638011,"Patio, Césped y Jardín"],[15684181,"Automotriz"],[133140011,"Tienda Kindle"],
    [2617941011,"Arte y Manualidades"],[18145289011,"Libros Audibles y Originales"],[16333372011,"Dispositivos Amazon y Accesorios"],[1055398,"Hogar y Cocina"],
    [1064954,"Productos de Oficina"],[2238192011,"Tarjetas Regalos"],[165793011,"Juguetes y Juegos"],[165796011,"Bebés"],
    [228013,"Herramientas y Mejoras del Hogar"],[229534,"Software"],[163856011,"Música Digital"],[283155,"Libros"],
    [2619525011,"Electrodomésticos"],[2619533011,"Productos para Animales"],[7141123011,"Ropa, Zapatos y Joyería"],[2625373011,"Películas y TV"]
  ].map(([id,name])=>({id,name})).sort((a,b)=>a.name.localeCompare(b.name,"es"));
  const sampleCategoryName=new Map(SAMPLE_CATEGORIES.map(c=>[c.id,c.name]));
  // Known categories in a list of numbers, once each, in alphabetical order.
  function knownSampleCategories(nodes){
    const wanted=new Set((Array.isArray(nodes)?nodes:[]).map(Number));
    return SAMPLE_CATEGORIES.filter(c=>wanted.has(c.id)).map(c=>c.id);
  }
  // The categories of one brand: its campaigns only, since Amazon's search also
  // returns brands whose name merely contains the words.
  function brandCategoryNodes(rows,brand){
    const key=normalizeBrand(brand);
    if(!key) return [];
    return knownSampleCategories((rows||[]).filter(c=>normalizeBrand(c?.brandName)===key).flatMap(c=>Array.isArray(c?.campaignBrowseNodes)?c.campaignBrowseNodes:[]));
  }
  function sampleCategoryNames(nodes){ return knownSampleCategories(nodes).map(id=>tr(sampleCategoryName.get(id))); }
  // Choices for the filter: only categories that have brands, plus how many have none.
  function sampleCategoryOptions(items){
    const counts=new Map(); let none=0;
    for(const item of items||[]){
      const known=knownSampleCategories(item?.categories);
      if(!known.length) none++;
      for(const id of known) counts.set(id,(counts.get(id)||0)+1);
    }
    return {options:SAMPLE_CATEGORIES.filter(c=>counts.has(c.id)).map(c=>({id:c.id,name:tr(c.name),count:counts.get(c.id)})),none};
  }
  // value: "" all brands, "none" brands without a category, otherwise a category number.
  function matchesSampleCategory(item,value){
    if(!value) return true;
    const known=knownSampleCategories(item?.categories);
    return value==="none"?!known.length:known.includes(Number(value));
  }
  // Brand names for the suggestion list: one spelling per brand, alphabetical.
  function uniqueBrandNames(names){
    const seen=new Map();
    for(const raw of names||[]){
      const name=String(raw||"").trim().replace(/\s+/g," ");
      const key=normalizeBrand(name);
      if(key && name.length<=100 && !seen.has(key)) seen.set(key,name);
    }
    return [...seen.values()].sort((a,b)=>a.localeCompare(b,"es",{sensitivity:"base"}));
  }
  // Is this brand already verified, or already sent by this user and waiting?
  function freeSampleDuplicate(brand,approvedRows,ownRows){
    const key=normalizeBrand(brand);
    if(!key) return null;
    const same=row=>normalizeBrand(row?.brand_name)===key;
    if((approvedRows||[]).some(same)) return "approved";
    if((ownRows||[]).some(row=>same(row)&&row?.status==="pending")) return "pending";
    return null;
  }
  // Where a conversation should sit in Amazon's Messages list, which is ordered by
  // latest message: its rank among the analyzed conversations by last activity.
  function conversationPositionHint(results,conversationKey,name){
    const dated=Object.entries(results||{}).filter(([,r])=>Number.isFinite(Date.parse(r?.fechaActividad)))
      .sort((a,b)=>Date.parse(b[1].fechaActividad)-Date.parse(a[1].fechaActividad));
    let index=conversationKey?dated.findIndex(([key])=>key===conversationKey):-1;
    if(index<0 && name) index=dated.findIndex(([,r])=>String(r?.marca||"")===String(name));
    return index>=0?{index,total:dated.length}:null;
  }
  const radarKey=(...parts)=>parts.map(p=>String(p??"").trim().toLowerCase()).join("|");
  // How urgent joining is. "last": ≥80 % of creator spots taken, ≤3 days left or
  // ≤10 % of the budget left; "filling": ≥50 %, ≤7 days or ≤30 %.
  const RADAR_LABELS={closed:"Cerrada",last:"Última oportunidad",filling:"Se está llenando",open:"Con cupo"};
  function radarStatus(row,now=Date.now()){
    const required=row?.required>0?row.required:null;
    const accepted=row?.accepted!=null?Math.max(0,row.accepted):null;
    const fill=required&&accepted!=null?Math.min(1,accepted/required):null;
    const remaining=required&&accepted!=null?Math.max(0,required-accepted):null;
    const daysLeft=row?.end?Math.ceil((row.end-now)/86400000):null;
    const budgetPct=row?.budgetTotal>0&&row.budgetLeft!=null?Math.max(0,Math.min(1,row.budgetLeft/row.budgetTotal)):null;
    const reasons=[];
    let level="open";
    if(row?.fullyClaimed || remaining===0 || (row?.end && row.end<now) || budgetPct===0){
      level="closed";
      reasons.push(row?.end && row.end<now?tr("la campaña terminó"):budgetPct===0?tr("sin presupuesto"):tr("cupo completo"));
    }else{
      if(fill!=null && fill>=0.8) reasons.push(tr("{n} % del cupo ocupado",{n:Math.round(fill*100)}));
      if(daysLeft!=null && daysLeft<=3) reasons.push(tr(daysLeft===1?"cierra en {n} día":"cierra en {n} días",{n:daysLeft}));
      if(budgetPct!=null && budgetPct<=0.1) reasons.push(tr("queda poco presupuesto"));
      if(reasons.length) level="last";
      else if((fill!=null&&fill>=0.5)||(daysLeft!=null&&daysLeft<=7)||(budgetPct!=null&&budgetPct<=0.3)) level="filling";
    }
    return {level,label:tr(RADAR_LABELS[level]),fill,remaining,accepted,required,daysLeft,budgetPct,reasons};
  }


  // Saved chat messages ("Mensajes predeterminados"). They live only in the
  // browser (chrome.storage.local) and are only ever sent after the user clicks.
  const SAVED_MESSAGE_LIMITS={items:20,name:30,text:5000,amazonChars:1000};
  // Only the address can go one line per message (owner's decision, 25.18.1).
  const ADDRESS_MESSAGE_ID="direccion";
  function defaultSavedMessages(){
    return [
      {id:"principal",name:"Mensaje principal",text:"",mode:"insert",splitLines:false},
      {id:"direccion",name:"Dirección",text:"",mode:"send",splitLines:true}
    ];
  }
  function normalizeSavedMessages(list){
    if(!Array.isArray(list)) return defaultSavedMessages();
    const out=[], seen=new Set();
    for(const raw of list){
      if(!raw||typeof raw!=="object") continue;
      let id=String(raw.id||"").replace(/[^A-Za-z0-9_-]/g,"").slice(0,40);
      if(!id||seen.has(id)) id="m"+(out.length+1)+"_"+seen.size;
      seen.add(id);
      out.push({
        id,
        name:String(raw.name||"").replace(/\s+/g," ").trim().slice(0,SAVED_MESSAGE_LIMITS.name),
        text:String(raw.text||"").replace(/\r\n?/g,"\n").slice(0,SAVED_MESSAGE_LIMITS.text),
        mode:raw.mode==="send"?"send":"insert",
        splitLines:id===ADDRESS_MESSAGE_ID&&!!raw.splitLines
      });
      if(out.length>=SAVED_MESSAGE_LIMITS.items) break;
    }
    return out;
  }
  // "{marca}" (or "{brand}") becomes the name of the brand whose chat is open.
  function fillMessageTemplate(text, brand){
    return String(text||"").replace(/\{\s*(marca|brand)\s*\}/gi,String(brand||"").trim());
  }
  // The texts to send for one saved message: one per non-empty line when
  // splitLines is on (Amazon joins line breaks into one paragraph), else one.
  function savedMessageParts(message, brand){
    const text=fillMessageTemplate(message?.text,brand);
    const parts=message?.splitLines
      ? text.split("\n").map(line=>line.replace(/\s+/g," ").trim()).filter(Boolean)
      : [text.trim()].filter(Boolean);
    return parts;
  }
  // Parts longer than Amazon's limit (1-based positions), so nothing is cut off.
  function tooLongParts(parts){
    return (parts||[]).map((p,i)=>String(p).length>SAVED_MESSAGE_LIMITS.amazonChars?i+1:0).filter(Boolean);
  }

  // 📨 Escribir a marcas (mensajes.html, owner's request 2026-11-12). Brands come from
  // Creator Connections' open campaigns; each message is sent only after the creator
  // reviews the list and clicks. The template and the history stay in this browser.
  const OUTREACH_LIMITS={blocks:4,blockChars:1000,history:5000};
  // One row per brand from campaign/search rows: its best open campaign (not full, not
  // joined), by commission, plus how many open campaigns it has.
  function outreachBrandRows(rows,joinedIds=new Set()){
    const byBrand=new Map();
    for(const c of rows||[]){
      const brand=String(c?.brandName||"").trim(), key=normalizeBrand(brand), id=String(c?.campaignId||"");
      if(!key || !/^[A-Za-z0-9._:-]{1,80}$/.test(id) || joinedIds.has(id)) continue;
      const accepted=Number(c.numberOfCreatorsAccepted), required=Number(c.numberOfCreatorsRequired);
      if(c.fullyClaimed || (required>0 && accepted>=required)) continue;
      const row={brand:brand.slice(0,100),brandKey:key,campaignId:id,campaignName:String(c.campaignName||"").slice(0,200),
        asin:asinList(c.campaignAsins)[0]||"",ratePercent:Number(c.commissionPercentage)||0,
        end:epochOrNull(c.actualEndDateTimeInEpochMills||c.scheduledEndDateTimeInEpochMills),
        providingSample:!!c.providingSample,campaigns:1};
      const prev=byBrand.get(key);
      if(!prev) byBrand.set(key,row);
      else byBrand.set(key,{...(row.ratePercent>prev.ratePercent?row:prev),campaigns:prev.campaigns+1});
    }
    return [...byBrand.values()];
  }
  // 🔎 Filtrar campañas (buscar.html, owner's request 2026-11-30): one row per campaign from
  // campaign/search, full or not, with its slots and whether the creator already accepted it.
  function campaignFilterRows(raw,joinedIds=new Set()){
    const out=[], seen=new Set();
    for(const c of campaignSearchRows(raw)){
      const id=String(c?.campaignId||""), brand=String(c?.brandName||"").trim().replace(/\s+/g," ");
      if(!/^[A-Za-z0-9._:-]{1,80}$/.test(id) || !brand || seen.has(id)) continue;
      seen.add(id);
      const accepted=Math.max(0,Number(c.numberOfCreatorsAccepted)||0), required=Math.max(0,Number(c.numberOfCreatorsRequired)||0);
      out.push({campaignId:id,brand:brand.slice(0,100),brandKey:normalizeBrand(brand),name:String(c.campaignName||"").slice(0,200),
        asin:asinList(c.campaignAsins)[0]||"",ratePercent:Number(c.commissionPercentage)||0,accepted,required,
        // Amazon's search list often counts one creator less than the campaign itself: a campaign with
        // 1 free slot is almost always full when opened (owner, 2026-11-30), so it counts as full.
        free:required>0?Math.max(0,required-accepted):null,full:!!c.fullyClaimed||(required>0&&accepted>=required-1),
        oneLeft:!c.fullyClaimed&&required>0&&accepted===required-1,
        joined:joinedIds.has(id),providingSample:!!c.providingSample,
        end:epochOrNull(c.actualEndDateTimeInEpochMills||c.scheduledEndDateTimeInEpochMills)});
    }
    return out;
  }
  // Filters and order of Filtrar campañas. Open campaigns first, then the accepted ones, then the full ones.
  function campaignFilterView(rows,o={},now=Date.now()){
    const day=864e5, n=v=>Math.max(0,Number(v)||0);
    const list=(rows||[]).filter(r=>
      r.required>=n(o.minSlots) && (!n(o.minFree)||(r.free!=null&&r.free>=n(o.minFree))) && r.ratePercent>=n(o.minRate) &&
      !(o.hideFull&&r.full&&!r.joined) && !(o.hideJoined&&r.joined) && !(o.hideBlocked&&r.blocked) &&
      !(o.onlyCollab&&!r.collab) && !(o.samplesOnly&&!r.providingSample) &&
      (!n(o.endDays)||(r.end>=now&&r.end-now<=n(o.endDays)*day)));
    const group=r=>r.joined?1:r.full?2:0;
    const by={slots:(a,b)=>b.required-a.required,free:(a,b)=>(b.free??-1)-(a.free??-1),end:(a,b)=>(a.end||9e15)-(b.end||9e15)}[o.sort]||((a,b)=>b.ratePercent-a.ratePercent);
    return list.sort((a,b)=>group(a)-group(b)||by(a,b)||b.ratePercent-a.ratePercent||a.brand.localeCompare(b.brand));
  }
  // Several campaigns of the same product (some brands open many for one product), owner's request
  // 2026-11-30: one row per product. Same product = same brand and same ASIN, or same brand and the same
  // product title (often the same product in another color or size). The list comes already filtered
  // and sorted, so each product's first campaign is its best one.
  function campaignProductGroups(list){
    const groups=[], byKey=new Map();
    const titleKey=s=>String(s||"").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[^a-z0-9]+/g," ").trim();
    for(const r of list||[]){
      const keys=[r.asin&&`${r.brandKey}|a|${r.asin}`, titleKey(r.productTitle).length>=12&&`${r.brandKey}|t|${titleKey(r.productTitle)}`].filter(Boolean);
      const g=keys.map(k=>byKey.get(k)).find(Boolean);
      if(g) g.more.push(r); else { const ng={lead:r,more:[]}; groups.push(ng); keys.forEach(k=>byKey.set(k,ng)); continue; }
      keys.forEach(k=>byKey.has(k)||byKey.set(k,g));
    }
    return groups;
  }
  // 🖼️ Product photo and title for each brand in Escribir a marcas (owner's request 2026-11-26).
  // Same request Amazon's own opportunities page sends to /connect/api/collaboration/asin/info,
  // seen read-only on 2026-11-26: {asinsByMarketplaceId:{<marketplace>:[asins]}, storeId, locale}.
  // 114 ASINs answered in one call. The answer is responses[0].asinToAsinInfoMap[asin].
  function asinInfoBody(asins,marketplaceId,storeId,locale){
    const list=[...new Set((asins||[]).filter(a=>/^[A-Z0-9]{10}$/.test(String(a))))].slice(0,150);
    const market=/^[A-Z0-9]{5,20}$/.test(String(marketplaceId||""))?String(marketplaceId):"ATVPDKIKX0DER";
    return list.length&&storeId?{asinsByMarketplaceId:{[market]:list},storeId:String(storeId),locale:locale==="en_US"?"en_US":"es_US"}:null;
  }
  // Amazon's answer is untrusted: only a plain image id becomes a URL on Amazon's image host.
  function asinInfoProducts(raw){
    const map=raw?.responses?.[0]?.asinToAsinInfoMap, out={};
    if(!map||typeof map!=="object") return out;
    for(const [asin,info] of Object.entries(map)){
      if(!/^[A-Z0-9]{10}$/.test(asin)) continue;
      const id=String(info?.asinImage?.physicalId||""), ext=String(info?.asinImage?.extension||"jpg").toLowerCase();
      out[asin]={
        image:/^[A-Za-z0-9+%_-]{5,60}$/.test(id)&&/^(jpg|jpeg|png|webp)$/.test(ext)?`https://m.media-amazon.com/images/I/${id}._SL200_.${ext}`:"",
        title:String(info?.title||"").replace(/[\u0000-\u001f]/g,"").trim().slice(0,200)
      };
    }
    return out;
  }
  // 📌 Pinterest (owner's request 2026-11-26). The pin's link is the creator's own affiliate
  // link: the product with her store tag (her Associates store id, e.g. «name-20»).
  function affiliateLink(asin,tag){
    if(!/^[A-Z0-9]{10}$/.test(String(asin||""))) return "";
    return `https://www.amazon.com/dp/${asin}`+(/^[A-Za-z0-9][A-Za-z0-9-]{1,40}-2\d$/.test(String(tag||""))?`?tag=${tag}`:"");
  }
  // The product of a pin made from the creator's own video: an ASIN or an Amazon product link.
  function asinFromText(text){
    const s=String(text||"").trim();
    if(/^[A-Z0-9]{10}$/i.test(s)) return s.toUpperCase();
    const m=s.match(/^https?:\/\/(?:www\.|smile\.)?amazon\.com\/(?:[^?#]*\/)?(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})(?:[/?#]|$)/i);
    return m?m[1].toUpperCase():"";
  }
  // A product title as people say it: up to the first «,», «|», « - », «(»… and at most max letters.
  function shortProductName(title,max=60){
    let s=String(title||"").replace(/\s+/g," ").trim().split(/\s*(?:[,|(\[]|\s[-–—:]\s)\s*/)[0].trim();
    if(s.length>max){ s=s.slice(0,max+1); s=s.slice(0,Math.max(s.lastIndexOf(" "),Math.floor(max*.6))).trim(); }
    return s;
  }
  // Title (Pinterest: 100), the big words on the image and the description (Pinterest: 500)
  // with the disclosure Amazon asks of its associates. mode "video" talks about the video.
  // variant 0-2: other words for another pin of the same product (Pinterest favors fresh pins).
  function pinTexts({product="",brand="",lang="es",mode="image",variant=0}={}){
    const name=shortProductName(product)||String(brand||"").trim()||(lang==="en"?"Amazon find":"Hallazgo de Amazon");
    const b=String(brand||"").replace(/\s+/g," ").trim().slice(0,40);
    const withBrand=b&&!name.toLowerCase().includes(b.toLowerCase())?(lang==="en"?`${name} by ${b}`:`${name} de ${b}`):name;
    const tag=b.replace(/[^A-Za-z0-9]/g,"");
    const tags=(lang==="en"?["#amazonfinds","#amazonmusthaves","#founditonamazon"]:["#amazonfinds","#hallazgosdeamazon","#amazonmusthaves"])
      .concat(tag.length>=3&&tag.length<=30?["#"+tag.toLowerCase()]:[]);
    const call=lang==="en"
      ?(mode==="video"?"Watch the video and tap the pin to see it on Amazon. 🛒":"Tap the pin to see it on Amazon. 🛒")
      :(mode==="video"?"Mira el video y toca el pin para verlo en Amazon. 🛒":"Toca el pin para verlo en Amazon. 🛒");
    const disclosure=lang==="en"?"As an Amazon Associate I earn from qualifying purchases.":"Como afiliado de Amazon, gano con las compras que califican.";
    const v=((Number(variant)||0)%3+3)%3, en=lang==="en";
    const title=[withBrand, en?`${withBrand}: my Amazon find`:`${withBrand}: mi hallazgo de Amazon`, en?`Worth it: ${withBrand}`:`Vale la pena: ${withBrand}`][v];
    const headline=[shortProductName(name,34), en?"My Amazon find":"Mi hallazgo de Amazon", en?"Have you seen this?":"¿Ya lo conocías?"][v];
    const opener=["", en?"I found it on Amazon. ":"Lo encontré en Amazon. ", en?"Worth a look. ":"Vale la pena verlo. "][v];
    return {
      title:title.slice(0,100),
      headline,
      description:`${opener}${withBrand}. ${call}\n\n${tags.join(" ")}\n\n${disclosure}`.slice(0,500),
      // Pinterest's alt text: what the picture is, for screen readers and search.
      alt:(mode==="video"?(en?`Video about ${withBrand}`:`Video sobre ${withBrand}`):(en?`Picture of ${withBrand}`:`Imagen de ${withBrand}`)).slice(0,500)
    };
  }
  // What the creator already has with a brand, most important first: a collaboration, a
  // reply, a message sent from this page, a message of theirs in the analysis, or nothing.
  // Only "new" brands are ticked by default.
  function outreachLabel(brandKey,{history,analysis,collabs}={}){
    if(collabs?.has?.(brandKey)) return {kind:"collab",stage:collabs.get(brandKey)||""};
    const seen=analysis?.get?.(brandKey);
    if(seen?.replied) return {kind:"replied"};
    const sent=history?.[brandKey];
    if(sent?.at) return {kind:"sent",at:sent.at};
    if(seen?.wrote) return {kind:"wrote"};
    return {kind:"new"};
  }
  // Brands from the analysis results (acaResultados): replied = the brand wrote at least
  // once; wrote = only the creator did.
  function outreachAnalysisMap(results){
    const out=new Map();
    for(const r of Object.values(results||{})){
      const key=normalizeBrand(r?.marca); if(!key) continue;
      const prev=out.get(key)||{replied:false,wrote:false};
      out.set(key,{replied:prev.replied||Number(r.mensajesMarca)>0,wrote:prev.wrote||Number(r.mensajesMios)>0});
    }
    return out;
  }
  // The messages for one brand: each non-empty block is one Amazon message (Amazon joins
  // line breaks), with {marca}, {campaña}, {asin}, {enlace} and {comision} filled in.
  function outreachParts(blocks,row){
    const vars={marca:row?.brand,brand:row?.brand,"campaña":row?.campaignName,campana:row?.campaignName,campaign:row?.campaignName,
      asin:row?.asin,enlace:row?.asin?`https://www.amazon.com/dp/${row.asin}`:"",link:row?.asin?`https://www.amazon.com/dp/${row.asin}`:"",
      comision:row?.ratePercent?`${Number(row.ratePercent).toFixed(0)} %`:"",commission:row?.ratePercent?`${Number(row.ratePercent).toFixed(0)} %`:"",
      producto:row?.productName||row?.campaignName,product:row?.productName||row?.campaignName,video:row?.videoUrl};
    return (Array.isArray(blocks)?blocks:[])
      .map(b=>String(b||"").replace(/\{\s*([\wñ]+)\s*\}/gi,(m,k)=>{ const v=vars[k.toLowerCase()]; return v==null?m:String(v).trim(); }).replace(/\s+/g," ").trim())
      .filter(Boolean).slice(0,OUTREACH_LIMITS.blocks);
  }
  // 🎁 «Me interesa» on Creator Connections (owner's request 2026-12-23): the message that asks for
  // a sample, in English (what is sent) and in Spanish (so the creator knows what it says).
  const INTEREST_TEMPLATE=Object.freeze({
    en:"Hi {brand} team! I'm an Amazon content creator and I'd love to make a video about your {product}. Would you be open to sending me a sample? I would test it and film an honest video showing how it works for shoppers on Amazon. Thank you, I look forward to hearing from you!",
    es:"¡Hola, equipo de {marca}! Creo contenido en Amazon y me encantaría hacer un video de su {producto}. ¿Podrían enviarme una muestra? La probaría y grabaría un video honesto que muestre cómo funciona a quienes compran en Amazon. ¡Gracias, espero su respuesta!"
  });
  const INTEREST_MAX=50;
  // The storefront goes last, in the same message: Amazon joins line breaks.
  function interestMessage(text,row,storefront=""){
    const body=outreachParts([text],row)[0]||"";
    return body&&storefront?`${body} My Amazon storefront: ${storefront}`:body;
  }
  // The campaigns the Radar hands to interesa.html, in its address or as a list (page data, not trusted): one per brand.
  function interestRows(source){
    let list=source; if(!Array.isArray(source)) try{ list=JSON.parse(decodeURIComponent(String(source||"").replace(/^#/,""))); }catch{}
    const out=new Map();
    for(const r of Array.isArray(list)?list.slice(0,INTEREST_MAX):[]){
      const brand=String(r?.brand||"").replace(/\s+/g," ").trim().slice(0,100), brandKey=normalizeBrand(brand), campaignId=String(r?.campaignId||"");
      if(!brandKey||out.has(brandKey)||!/^[A-Za-z0-9._:-]{1,80}$/.test(campaignId)) continue;
      out.set(brandKey,{brand,brandKey,campaignId,campaignName:String(r.campaignName||"").slice(0,200),
        asin:/^[A-Z0-9]{10}$/.test(String(r.asin||""))?r.asin:"",ratePercent:Number(r.ratePercent)||0});
    }
    return [...out.values()];
  }
  // «Aceptar también las campañas»: what to tell the creator about each one.
  function acceptOutcome(accept){
    if(!accept) return null;
    if(accept.accepted) return {ok:true,text:"campaña aceptada"};
    if(accept.reason==="joined") return {ok:true,text:"esa campaña ya estaba aceptada"};
    return {ok:false,text:{gone:"campaña sin aceptar: ya no está abierta",full:"campaña sin aceptar: ya no tiene cupos"}[accept.reason]||"campaña sin aceptar: acéptala tú en Amazon"};
  }
  // 📤 Send a video to accepted campaigns (owner's request 2026-11-13). Amazon takes the
  // video's link (collaboration/creator/content/add, seen in Amazon's page code); the link is
  // the storefront video page the a.co share link opens. Only amazon.com storefront videos.
  function storefrontVideoUrl(handle,aci){
    return /^[A-Za-z0-9._-]{1,80}$/.test(String(handle||""))&&/^amzn1\.vse\.video\.[a-f0-9]{32}$/i.test(String(aci||""))
      ?`https://www.amazon.com/shop/${handle}/video/${aci}`:"";
  }
  // Amazon's own edit page for one video (seen 2026-11-27: «Administrar» opens /creatorhub/video/<hex>).
  // «Eliminar en Amazon» (owner, 2026-12-05): Creator Hub's video list; creatorhub-delete.js finds and frames the row.
  function creatorDeleteUrl(aci){
    const hex=(String(aci||"").match(/^amzn1\.vse\.video\.([a-f0-9]{32})$/i)||[])[1];
    return hex?`https://www.amazon.com/creatorhub/manage#mila-eliminar=${hex.toLowerCase()}`:"";
  }
  function creatorEditUrl(aci){
    const hex=(String(aci||"").match(/^amzn1\.vse\.video\.([a-f0-9]{32})$/i)||[])[1];
    return hex?`https://www.amazon.com/creatorhub/video/${hex.toLowerCase()}`:"";
  }
  // 🎨 Accepted campaigns (no content yet, not ended, not sent) for another color or model of a
  // product on one of her videos, when no video has that color: the video can't be sent until she
  // adds the color (owner, 2026-12-03). families: {asin:{siblings,names}} of her tagged products.
  function variantNeeds({videos=[],joined=[],families={},sent={},now=Date.now()}={}){
    const out=[], tagged=new Set((videos||[]).flatMap(v=>v?.asins||[]));
    for(const c of joined||[]){
      const id=String(c?.campaignId||""), asins=Array.isArray(c?.asins)?c.asins:[];
      if(!id||sent?.[id]||c.contentCount!==0||(c.end&&c.end<=now)||asins.some(a=>tagged.has(a))) continue;
      let hit=null;
      for(const v of videos||[]){
        for(const a of v?.asins||[]){
          const f=families[a]; const other=asins.find(x=>(f?.siblings||[]).includes(x));
          if(other){ hit={video:v,mine:a,variant:other,names:f.names||{}}; break; }
        }
        if(hit) break;
      }
      if(!hit) continue;
      out.push({campaignId:id,brand:c.brand||"",campaignName:c.name||"",ratePercent:c.ratePercent||0,end:c.end||null,
        videoAci:hit.video.aci,videoTitle:hit.video.title||"",mineAsin:hit.mine,mineName:hit.names[hit.mine]||"",variantAsin:hit.variant,variantName:hit.names[hit.variant]||""});
    }
    return out;
  }
  const isStorefrontVideoUrl=url=>/^https:\/\/www\.amazon\.com\/shop\/[A-Za-z0-9._-]{1,80}\/video\/amzn1\.vse\.video\.[a-f0-9]{32}$/i.test(String(url||""));
  // Accepted campaigns with no content yet that one of the creator's videos (newest first)
  // shows the product of (the campaign's ASINs include its variants). Campaigns sent from
  // here (sent: {campaignId: {at}}) stay in the list as sent, never to be sent again.
  // ⏱ Tiempo ahorrado (owner's request 2026-11-29): each action Mila.Desk does, counted per
  // account in this browser, times what it takes by hand on Amazon minus what it takes here.
  // Approximate on purpose: the seconds are estimates the owner approved.
  // [kind, label, seconds by hand, seconds with Mila.Desk]
  const TIME_SAVED=[
    ["savedMessage","Mensajes predeterminados",60,15],
    ["outreach","Escribir a marcas (también Insistir)",180,30],
    ["accept","Campañas aceptadas",120,30],
    ["videoSend","Videos enviados a campañas",180,30],
    ["analysis","Conversaciones revisadas en el análisis",20,0],
    ["collab","Colaboraciones marcadas",30,5],
    ["download","Videos descargados",120,30],
    ["pin","Pines de Pinterest",240,60]
  ];
  function timeSavedAdd(counts,kind,n=1){
    if(!TIME_SAVED.some(t=>t[0]===kind)) return counts||{};
    const add=Math.min(5000,Math.max(0,Math.floor(Number(n)||0)));
    return {...(counts||{}),[kind]:Math.max(0,Math.floor(Number(counts?.[kind])||0))+add};
  }
  // The saved copy is {devices:{<computer>:{counts,since,at}}}; the first version kept one
  // {counts,since} per computer, read here as that computer's ("local").
  function timeSavedDevices(doc){
    if(doc?.devices&&typeof doc.devices==="object") return doc.devices;
    return doc?.counts?{local:{counts:doc.counts,since:doc.since||null,at:Number(doc.since)||0}}:{};
  }
  function timeSavedTotals(doc){
    let counts={}, since=null;
    for(const d of Object.values(timeSavedDevices(doc))){
      for(const [k,n] of Object.entries(d?.counts||{})) counts=timeSavedAdd(counts,k,n);
      if(d?.since&&(!since||d.since<since)) since=d.since;
    }
    return {counts,since};
  }
  // ⏱ Per day (owner's request 2026-12-03): each computer also keeps its counts per local day
  // (from midnight), the last TIME_SAVED_DAYS days, so «Hoy» starts again every night.
  const TIME_SAVED_DAYS=60;
  function dayKey(ts=Date.now()){
    const d=new Date(ts), p=n=>String(n).padStart(2,"0");
    return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}`;
  }
  // 🪪 Media kit visits: rows [{day:"YYYY-MM-DD",views}] → total and the last 7 days (today included).
  function mediaKitViews(rows,now=Date.now()){
    const from=dayKey(now-6*864e5); let total=0, week=0;
    for(const r of Array.isArray(rows)?rows:[]){ const n=Math.max(0,Math.floor(Number(r?.views)||0)); total+=n; if(String(r?.day||"")>=from) week+=n; }
    return {total,week};
  }
  // 🏆 «Con Mila.Desk» (owner's request 2026-12-05): what each Kit tool achieved, over the Tiempo
  // ahorrado card. counts: timeSavedTotals; videoSent {campaignId:{at}}; outreach history {brandKey:{at,status}};
  // results: acaResultados; titleLog/presence: Hospital's before/after.
  function achievements({counts,videoSent,outreach,results,titleLog,presence}={},now=Date.now()){
    const c=isPlainObject(counts)?counts:{}, n=k=>Math.max(0,Math.floor(Number(c[k])||0));
    const sentAt=new Map();
    for(const [k,e] of Object.entries(isPlainObject(outreach)?outreach:{})) if(e&&e.status!=="held"&&Number(e.at)) sentAt.set(k,Number(e.at));
    // shortcut: «replied» = brand messages and activity after her message, as of the last analysis; a brand
    // that wrote long before and was written again shows as replied too.
    const replied=new Set();
    for(const r of Object.values(results||{})){
      const key=normalizeBrand(r?.marca), at=sentAt.get(key);
      if(at&&Number(r.mensajesMarca)>0&&Date.parse(r.fechaActividad)>=at) replied.add(key);
    }
    let fixed=0;
    for(const [aci,entry] of Object.entries(isPlainObject(titleLog)?titleLog:{})) if(videoChangeStatus(entry,videoLooks(presence,aci),now)?.verdict==="better") fixed++;
    return {accepted:n("accept"),videosSent:Math.max(n("videoSend"),Object.keys(isPlainObject(videoSent)?videoSent:{}).length),
      written:Math.max(n("outreach"),sentAt.size),replied:replied.size,fixed,savedMessages:n("savedMessage"),downloads:n("download"),pins:n("pin")};
  }
  function timeSavedAddDay(days,kind,n=1,now=Date.now()){
    const out={...(days&&typeof days==="object"?days:{})}, today=dayKey(now);
    out[today]=timeSavedAdd(out[today],kind,n);
    for(const k of Object.keys(out).sort().slice(0,-TIME_SAVED_DAYS)) delete out[k];
    return out;
  }
  // All computers added up: {day: counts}.
  function timeSavedByDay(doc){
    const out={};
    for(const d of Object.values(timeSavedDevices(doc)))
      for(const [day,counts] of Object.entries(d?.days||{}))
        if(/^\d{4}-\d{2}-\d{2}$/.test(day)) for(const [k,n] of Object.entries(counts||{})) out[day]=timeSavedAdd(out[day],k,n);
    return out;
  }
  function timeSavedSummary(counts){
    const rows=TIME_SAVED.map(([kind,label,manual,mila])=>{
      const n=Math.max(0,Math.floor(Number(counts?.[kind])||0));
      return {kind,label,n,manual,mila,saved:(manual-mila)*n};
    });
    return {rows,total:rows.reduce((a,r)=>a+r.saved,0)};
  }
  // 📅 «Lo que Mila.Desk hizo por ti este mes» (owner, 2026-12-02): the counts are totals since the
  // start, so the first time in each month a copy is kept; in the next month the difference is that
  // month's summary. Returns what to keep now and the summary to show (null when nothing to show).
  // 🔔 Campañas nuevas (owner's idea #4, 2026-12-03): after a check, which open campaigns for her
  // videos she hasn't been told about. prev = {seen:{id:firstSeenAt}, pending:[ids]} or null; open =
  // {id:{brand,name,ratePercent}}. The first check tells her about all of them (so she sees it work).
  // Only campaigns still open are kept, so the record never grows.
  // partial: only some products were checked, so campaigns not found now may still be open on the others;
  // they are remembered 120 days (a whole round takes less) and not announced again.
  function campaignWatchMerge(prev,open,now=Date.now(),partial=false){
    const seen={}, ids=Object.keys(open||{}), before=prev?.seen||{}, waiting=new Set(prev?.pending||[]);
    if(partial) for(const [id,at] of Object.entries(before)) if(now-at<120*864e5) seen[id]=at;
    for(const id of ids) seen[id]=before[id]||now;
    const pending=ids.filter(id=>!prev||!before[id]||waiting.has(id));
    return {seen,pending,fresh:ids.filter(id=>!before[id]).length,checkedAt:now};
  }
  function monthSummary(snap,counts,month){
    const keep={month,counts:{...(counts||{})}};
    if(!snap?.month||!/^\d{4}-\d{2}$/.test(snap.month)||snap.month>=month) return {keep:snap?.month===month?snap:keep,summary:null};
    const diff={};
    for(const [k] of TIME_SAVED){ const d=Math.max(0,Math.floor(Number(counts?.[k])||0)-Math.floor(Number(snap.counts?.[k])||0)); if(d) diff[k]=d; }
    const s=timeSavedSummary(diff);
    return {keep,summary:s.total>0?{month:snap.month,rows:s.rows.filter(r=>r.n>0).sort((a,b)=>b.saved-a.saved),total:s.total}:null};
  }
  // 45 s · 12 min · 3 h 5 min · 2 d 4 h
  function formatSaved(seconds){
    const s=Math.max(0,Math.round(Number(seconds)||0));
    if(s<60) return `${s} s`;
    const m=Math.round(s/60);
    if(m<60) return `${m} min`;
    const h=Math.floor(m/60), mm=m%60;
    if(h<24) return mm?`${h} h ${mm} min`:`${h} h`;
    const d=Math.floor(h/24), hh=h%24;
    return hh?`${d} d ${hh} h`:`${d} d`;
  }
  // From any Mila.Desk page or panel: the background adds it to the signed-in account.
  function timeSavedCount(kind,n=1){
    try{ const r=chrome.runtime.sendMessage({type:"MILA_TIME_SAVED_ADD",kind,n}); if(r&&r.catch) r.catch(()=>{}); }catch{}
  }
  function videoSubmissions({videos=[],joined=[],handle="",sent={},now=Date.now()}={}){
    const out=[];
    for(const c of joined||[]){
      const id=String(c?.campaignId||"");
      const done=!!sent?.[id];
      if(!id||!c.adId||(!done&&(c.contentCount!==0||(c.end&&c.end<=now)))) continue;
      const asins=new Set(c.asins||[]);
      const video=(videos||[]).find(v=>(v?.asins||[]).some(a=>asins.has(a)));
      const videoUrl=video&&storefrontVideoUrl(handle,video.aci);
      if(!done&&!videoUrl) continue;
      out.push({campaignId:id,adId:String(c.adId),creatorId:c.creatorId||"",brand:c.brand||"",campaignName:c.name||"",ratePercent:c.ratePercent||0,end:c.end||null,
        asin:(video?.asins||[]).find(a=>asins.has(a))||(c.asins||[])[0]||"",videoTitle:video?.title||"",
        videoUrl:done?String(sent[id].url||videoUrl||""):videoUrl,sent:done,sentAt:done?Number(sent[id].at)||null:null});
    }
    return out.sort((a,b)=>a.sent-b.sent||(a.end||Infinity)-(b.end||Infinity));
  }
  // Amazon's answer to chat/message/send ({status, messageId}, read in Amazon's page code on
  // 2026-11-12): anything but SUCCESS means Amazon held the message.
  const outreachSendOk=res=>String(res?.status||"").toUpperCase()==="SUCCESS";
  // The brand's chat in chat/search (by campaign, or by name for a follow-up, where only
  // that exact brand counts): a brand that can be written to.
  function outreachChat(addressBook,brandKey=""){
    const entry=(Array.isArray(addressBook)?addressBook:[]).find(a=>a?.actorType==="BRAND"&&a?.contextValidatorToken&&(!a.communicationStatus||a.communicationStatus==="READ_WRITE")&&(!brandKey||normalizeBrand(a.actorName)===brandKey));
    return entry?{token:String(entry.contextValidatorToken),brand:String(entry.actorName||"")}:null;
  }
  // 📌 Insistir (owner's request 2026-11-13): brands the creator wants an answer from. One
  // message per brand per week at most, for every send from this page (owner's rule: more
  // often could get the Amazon account reported). After FOLLOW_UP_NO_REPLY tries the brand
  // shows «Sin respuesta», though the creator can still write once a week.
  const FOLLOW_UP_DAYS=7, FOLLOW_UP_NO_REPLY=5, FOLLOW_UP_LIMIT=500, WEEK_MS=FOLLOW_UP_DAYS*864e5;
  // When this brand can get another message: a week after the last one that reached it.
  const outreachNextAllowed=entry=>Number(entry?.at)>0&&Number(entry?.parts)>0?Number(entry.at)+WEEK_MS:0;
  const outreachTooSoon=(entry,now=Date.now())=>outreachNextAllowed(entry)>now;
  function addFollowUp(list,row,now=Date.now()){
    const key=normalizeBrand(row?.brand); if(!key) return list||{};
    const prev=list?.[key];
    const all={...(list||{}),[key]:{brand:String(row.brand).slice(0,100),campaignId:String(row.campaignId||prev?.campaignId||"").slice(0,80),
      campaignName:String(row.campaignName||prev?.campaignName||"").slice(0,200),asin:/^[A-Z0-9]{10}$/.test(String(row.asin||""))?row.asin:(prev?.asin||""),
      ratePercent:Number(row.ratePercent)||prev?.ratePercent||0,addedAt:prev?.addedAt||now,tries:prev?.tries||0,replied:prev?.replied||false,checkedAt:prev?.checkedAt||0}};
    const keys=Object.keys(all);
    return keys.length<=FOLLOW_UP_LIMIT?all:Object.fromEntries(keys.sort((a,b)=>all[b].addedAt-all[a].addedAt).slice(0,FOLLOW_UP_LIMIT).map(k=>[k,all[k]]));
  }
  // The list as the page shows it: replied, ready today, waiting until a date, or no reply yet.
  function followUpView(list,history,now=Date.now()){
    return Object.entries(list||{}).map(([key,f])=>{
      const next=outreachNextAllowed(history?.[key]);
      const state=f.replied?"replied":next>now?"waiting":(f.tries||0)>=FOLLOW_UP_NO_REPLY?"noreply":"due";
      return {...f,brandKey:key,lastAt:Number(history?.[key]?.at)||0,nextAt:next,state};
    }).sort((a,b)=>(a.state==="due"?0:1)-(b.state==="due"?0:1)||(a.nextAt-b.nextAt)||a.brand.localeCompare(b.brand));
  }
  // messages/list (chatMessages, sender.type BRAND or CREATOR): the brand answered when the
  // newest message is theirs.
  function brandAnsweredLast(messages){
    let last=null;
    for(const m of Array.isArray(messages)?messages:[]){ const at=Number(m?.createdTimestamp)||0; if(!last||at>=last.at) last={at,type:String(m?.sender?.type||"").toUpperCase()}; }
    return last?.type==="BRAND";
  }

  // 🚫 Marcas tachadas (owner's request 2026-11-22): brands the creator does not want to write
  // to, for example because they never send samples. They show crossed out where campaigns are
  // listed and Mila.Desk never sends them a message from Escribir a marcas or Insistir.
  const BLOCK_REASONS=Object.freeze({no_samples:"No envía muestras",no_reply:"No responde",other:"No escribir"});
  const BLOCKED_LIMIT=1000;
  function addBlockedBrand(list,row,now=Date.now()){
    const key=normalizeBrand(row?.brand); if(!key) return list||{};
    const reason=Object.hasOwn(BLOCK_REASONS,row?.reason)?row.reason:"other";
    const all={...(list||{}),[key]:{brand:String(row.brand).trim().slice(0,100),reason,note:String(row?.note||"").trim().slice(0,80),at:now}};
    return keepNewest(all,BLOCKED_LIMIT,v=>Number(v?.at)||0);
  }
  // 💡 Sugerir tachar (owner's request 2026-11-22): a brand message that says it does not send
  // samples, in Spanish or English. Only the yes/no is kept, never the text.
  const NO_SAMPLES_RE=[
    /\bno\s+(?:enviamos|ofrecemos|damos|mandamos|proporcionamos|regalamos|estamos\s+(?:enviando|ofreciendo|dando))\s+(?:\w+\s+){0,2}(?:muestras?|productos?\s+(?:gratis|gratuitos?))/i,
    /\bno\s+(?:podemos|es\s+posible)\s+(?:enviar|ofrecer|dar|mandar|proporcionar)(?:te|le|les)?\s+(?:\w+\s+){0,2}(?:muestras?|productos?\s+(?:gratis|gratuitos?))/i,
    /\b(?:sin|no\s+hay|no\s+tenemos)\s+muestras?\b/i,
    /\b(?:do\s+not|don['’]t|cannot|can['’]t|can\s+not|are\s+(?:not|unable)\s+(?:able\s+)?to|aren['’]t\s+able\s+to|won['’]t|will\s+not|unable\s+to)\s+(?:currently\s+)?(?:send|offer|provide|give|ship|supply)\s+(?:out\s+)?(?:any\s+)?(?:free\s+)?(?:samples?|products?\s+for\s+free|free\s+products?)/i,
    /\bno\s+(?:free\s+)?samples?\b/i,
    /\bsamples?\s+(?:are|is)\s+not\s+(?:available|provided|offered)/i
  ];
  const saysNoSamples=text=>{ const t=String(text||"").slice(0,4000); return !!t&&NO_SAMPLES_RE.some(r=>r.test(t)); };
  // Brands seen saying so, without the ones already crossed out or dismissed.
  const noSampleSuggestions=(seen,blocked)=>Object.entries(seen||{}).filter(([k,v])=>v&&!v.dismissed&&!(blocked&&Object.hasOwn(blocked,k)))
    .map(([brandKey,v])=>({brandKey,brand:String(v.brand||""),at:Number(v.at)||0})).sort((a,b)=>b.at-a.at);
  const blockedEntry=(list,brand)=>{ const key=normalizeBrand(brand); return key&&list&&Object.hasOwn(list,key)?list[key]:null; };
  // The words shown on the crossed-out brand (Spanish key; the pages translate it).
  const blockedReasonText=entry=>entry?.note||BLOCK_REASONS[entry?.reason]||BLOCK_REASONS.other;

  // History kept in this browser: newest wins, oldest dropped past the limit.
  function addOutreachHistory(history,brandKey,entry){
    const all={...(history||{}),[brandKey]:entry};
    const keys=Object.keys(all);
    if(keys.length<=OUTREACH_LIMITS.history) return all;
    keys.sort((a,b)=>(all[b]?.at||0)-(all[a]?.at||0));
    return Object.fromEntries(keys.slice(0,OUTREACH_LIMITS.history).map(k=>[k,all[k]]));
  }


  // ☁️ Copy in Supabase (user_backups, 25.50.0) of what lived only in this browser. Records
  // that only grow (sends, sales days, products) are always joined, so no browser loses one;
  // lists the creator edits (📌, saved messages, templates) are joined the first time only.
  const BACKUP_DOCS=Object.freeze(["outreach","follow","saved_messages","templates","sales_days","sales_cc","sales_products","blocked","time_saved","video_sent","video_changes","video_presence","cover_designs"]);
  const BACKUP_ALWAYS_MERGE=Object.freeze(["outreach","sales_days","sales_cc","sales_products","time_saved","video_sent","video_changes","video_presence"]);
  const BACKUP_MAX_BYTES=1900000;
  const isPlainObject=v=>!!v&&typeof v==="object"&&!Array.isArray(v);
  function newerPerKey(a,b,stamp){
    const out={...(isPlainObject(b)?b:{})};
    for(const [k,v] of Object.entries(isPlainObject(a)?a:{})) if(!(k in out)||stamp(v)>=stamp(out[k])) out[k]=v;
    return out;
  }
  function keepNewest(map,limit,stamp){
    const keys=Object.keys(map); if(keys.length<=limit) return map;
    return Object.fromEntries(keys.sort((x,y)=>stamp(map[y])-stamp(map[x])).slice(0,limit).map(k=>[k,map[k]]));
  }
  // The joined copy of one kind of data; the local copy wins a tie.
  // Same content whatever the order of the keys: Supabase (jsonb) gives them back in its own order, so a
  // plain text comparison sent every copy again after each read (2026-12-16: 6 of every 10 uploads).
  function sameData(a,b){
    const sorted=(_,v)=>isPlainObject(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v;
    return JSON.stringify(a??null,sorted)===JSON.stringify(b??null,sorted);
  }
  function mergeBackupDoc(doc,local,cloud){
    const empty=v=>v==null||v===""||(Array.isArray(v)?!v.length:isPlainObject(v)&&!Object.keys(v).length);
    if(empty(cloud)) return local;
    if(empty(local)) return cloud;
    const at=v=>Number(v?.at)||0;
    if(doc==="outreach") return keepNewest(newerPerKey(local,cloud,at),OUTREACH_LIMITS.history,at);
    if(doc==="follow"){ const st=v=>Math.max(Number(v?.addedAt)||0,Number(v?.checkedAt)||0)+(Number(v?.tries)||0); return keepNewest(newerPerKey(local,cloud,st),FOLLOW_UP_LIMIT,v=>Number(v?.addedAt)||0); }
    if(doc==="sales_days"||doc==="sales_cc"){
      const days={...(cloud?.days||{}),...(local?.days||{})};
      return {...cloud,...local,days:Object.fromEntries(Object.entries(days).sort((a,b)=>b[0].localeCompare(a[0])).slice(0,120))};
    }
    if(doc==="sales_products"){ const seen=v=>Number(v?.seenAt)||0; return {...cloud,...local,products:keepNewest(newerPerKey(local?.products,cloud?.products,seen),SALES_PRODUCTS_MAX,seen)}; }
    if(doc==="blocked") return keepNewest(newerPerKey(local,cloud,at),BLOCKED_LIMIT,at);
    // «Mis diseños» of Crear portada: both lists joined (same saved moment = same design), newest first, 60 at most.
    if(doc==="cover_designs"){ const seen=new Set(); return [...(Array.isArray(local)?local:[]),...(Array.isArray(cloud)?cloud:[])].filter(d=>d&&!seen.has(at(d))&&seen.add(at(d))).sort((a,b)=>at(b)-at(a)).slice(0,60); }
    // Each computer keeps its own counts (summed when shown): the newest copy of each one wins.
    if(doc==="time_saved") return {devices:newerPerKey(timeSavedDevices(local),timeSavedDevices(cloud),at)};
    if(doc==="video_sent") return keepNewest(newerPerKey(local,cloud,at),500,at);
    if(doc==="video_changes") return mergeTitleLog(local,cloud);
    if(doc==="video_presence") return mergePresence(local,cloud);
    if(doc==="templates") return {...cloud,...Object.fromEntries(Object.entries(local).filter(([,v])=>!empty(v)))};
    return local;
  }
  const backupSize=v=>{ try{ return encodeURIComponent(JSON.stringify(v)).replace(/%[0-9A-F]{2}/g,"x").length; }catch{ return Infinity; } };

  // Access codes in batches (admin page, owner's request 2026-11-12): one code per person,
  // grouped by the name they were created with (for example, a mentor's students).
  const CODE_BATCH_LIMIT=300;
  function groupBetaCodes(codes){
    const groups=new Map();
    for(const c of codes||[]){
      const label=String(c?.label||"").trim(), key=label||"\u0000"+String(c?.code||"");
      if(!groups.has(key)) groups.set(key,{label,codes:[],uses:0,max:0});
      const g=groups.get(key); g.codes.push(c); g.uses+=Math.min(Number(c?.uses)||0,Number(c?.max_uses)||0); g.max+=Number(c?.max_uses)||0;
    }
    return [...groups.values()];
  }
  // Mentors panel (owner's request, 2026-11-15; «Propuesta de Alianza … Mentoras»). Where
  // each student of a mentor stands today, from admin_mentor_students():
  // pagando: a Paddle subscription with access; pago_fallido: Paddle couldn't charge and is retrying
  // (owner's request 2026-11-28: shown as paying, the mentor looked for a payment that wasn't there);
  // cancelo: had a subscription that ended; gratis: the code's free month is still running;
  // otro_acceso: has a gift or Premium given by an administrator, without a subscription;
  // sin_pagar: the free month ended and no subscription followed.
  // sin_tarjeta: redeemed a code that asks for a card, but hasn't put the card yet (owner's
  // request 2026-11-27: she was shown as «Terminó sin pagar»); only card codes give no plan.
  function mentorStudentState(row,now=Date.now()){
    const status=String(row?.sub_status||""), access=String(row?.sub_access||"");
    if(status){
      // Paying only after a real charge (owner's decision, 2026-11-16): the 14-day trial is free time.
      if(access==="active"&&status==="on_trial") return "gratis";
      if(status==="past_due") return "pago_fallido";
      if(access==="active"&&status==="active") return "pagando";
      return "cancelo";
    }
    if(!row?.plan) return "sin_tarjeta";
    const until=Date.parse(row?.plan_expires_at||""), running=!Number.isFinite(until)||until>now;
    if(row?.plan==="beta"&&running) return "gratis";
    // A gift or Premium you gave by hand (for example, the mentor herself): not a student who stopped.
    if((row?.plan==="regalo"||row?.plan==="premium"||row?.plan==="admin")&&running) return "otro_acceso";
    return "sin_pagar";
  }
  // Raffle from more than 25 paying students (owner, 2026-11-30; it was 5).
  const ALLIANCE_MONTHS=3, MENTOR_RAFFLE_MIN=26; // 3 months for everyone (owner, 2026-12-16; mentors had 6)
  // A mentor gets 1 year of free Premium from the day she joined (partners on «No paga Premium»);
  // if it ends earlier, Premium ends with it (owner, 2026-11-30; no day-90 / 3-students rule).
  function mentorFreeYearEnd(startedAt){
    const m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(String(startedAt||"")); if(!m) return null;
    const d=new Date(Date.UTC(+m[1]+1,+m[2]-1,+m[3]));
    if(d.getUTCDate()!==+m[3]) d.setUTCDate(0); // 29 Feb → 28 Feb
    return d.toISOString().slice(0,10);
  }
  // Counts and reminders for one partner. The alliance (ALLIANCE_MONTHS) starts
  // on the first paid charge of one of her students (owner, 2026-11-24), given as firstPaidAt; a
  // mentor's free Premium year still counts from started_at (the date she joined). Every month
  // of the alliance with 26+ paying, a mentor gets 1 raffle of 1 free month; influencers have no
  // free-year or raffle rules (2026-11-21).
  // «Regalo de Mila.Desk» (kind "mila", 2026-11-24) is the owner's own group: counts only, no alliance rules.
  function mentorSummary({codes=[],students=[],mentor=null,now=Date.now(),kind="mentora",firstPaidAt=null,freeYear=true}={}){
    const influencer=kind==="influencer", months=ALLIANCE_MONTHS;
    if(kind==="mila"){ mentor=null; firstPaidAt=null; }
    const count={gratis:0,pagando:0,pago_fallido:0,cancelo:0,sin_pagar:0,sin_tarjeta:0,otro_acceso:0};
    for(const s of students||[]) count[mentorStudentState(s,now)]++;
    const used=(codes||[]).filter(c=>Number(c?.uses)>0).length;
    const alerts=[];
    const start=/^\d{4}-\d{2}-\d{2}$/.test(String(firstPaidAt||""))?Date.parse(firstPaidAt+"T00:00:00"):NaN;
    let endsAt=null;
    if(Number.isFinite(start)){
      const end=new Date(start); end.setMonth(end.getMonth()+months); endsAt=end.getTime();
      const left=Math.ceil((endsAt-now)/864e5);
      alerts.push({kind:"info",text:`La alianza de ${months} meses empezó el ${firstPaidAt.split("-").reverse().join("/")}, con la primera suscripción pagada.`});
      if(left<=0) alerts.push({kind:"warn",text:`La alianza de ${months} meses ya terminó: renuévala o márcala como terminada.`});
      else if(left<=30) alerts.push({kind:"warn",text:`La alianza termina en ${left} días.`});
    } else if(kind!=="mila") alerts.push({kind:"info",text:`La alianza de ${months} meses empieza con la primera suscripción pagada de ${influencer?"alguien de su público":"uno de sus alumnos"}.`});
    if(kind==="mentora"&&freeYear){ // not for a partner who pays her Premium
      const yearEnd=mentorFreeYearEnd(mentor?.started_at);
      alerts.push({kind:"info",text:yearEnd?`Su año de Premium gratis va hasta el ${yearEnd.split("-").reverse().join("/")}.`:"Pon la fecha de inicio para ver hasta cuándo va su año de Premium gratis."});
    }
    // Raffle (owner, 2026-11-30; it was every 2 months): every month of an active alliance, with 26+
    // paying students, 1 raffle among her paying students; the prize is 1 free month that the owner
    // applies as a 100 % discount. A raffle not done in its month does not carry over.
    if(!influencer&&Number.isFinite(start)&&now>=start&&now<endsAt&&mentor?.active!==false&&count.pagando>=MENTOR_RAFFLE_MIN){
      const s=new Date(start), periodEnd=new Date(start);
      const months=(new Date(now).getFullYear()-s.getFullYear())*12+new Date(now).getMonth()-s.getMonth()-(new Date(now).getDate()<s.getDate()?1:0);
      periodEnd.setMonth(s.getMonth()+months+1);
      alerts.push({kind:"ok",text:`Tiene ${count.pagando} alumnos pagando: le toca 1 sorteo de 1 mes gratis antes del ${new Date(Math.min(periodEnd.getTime(),endsAt)-864e5).toLocaleDateString("es-DO")} (no se acumula). Solo entre alumnas que ya pagan.`});
    }
    if(mentor&&mentor.active===false) alerts.unshift({kind:"warn",text:"Alianza marcada como terminada."});
    return {count,codes:(codes||[]).length,used,free:(codes||[]).filter(c=>c?.active&&Number(c?.uses)<Number(c?.max_uses)).length,endsAt,alerts};
  }
  // Mentor commission (proposal, 2026-11): on the owner's net (Paddle "earnings": after tax and
  // Paddle's fee), minus refunds. A charge counts 30 days after it was paid;
  // under 50 USD owed it carries over to the next month.
  // 2026-11-21 (owner's decisions): an annual charge gives a mentor a fixed 25 USD every year
  // (no percentage); an influencer gets a fixed 5 USD once per person, on
  // that person's first charge («Propuesta … Influencers»).
  const COMMISSION_HOLD_DAYS=30, COMMISSION_MIN_CENTS=5000; // 50 USD since 2026-12-11 (owner): sending less costs too much
  // Every mentor earns a flat 25 % since 2026-12-11 (owner); before, Ysmalia and Mayde had 25–40 % tiers.
  const COMMISSION_RATE=0.25;
  // Fixed commissions by type. Influencer: 5 USD for a monthly first charge, 15 USD for an annual one (owner, 2026-11-21).
  const FIXED_COMMISSION_CENTS={anual:2500,primero:500,primero_anual:1500};
  // Tax half and half (owner, 2026-12-17): on charges from this date the buyer's tax is shared equally
  // with the partner: monthly = 25 % of (net - tax), fixed = fixed - tax/2. Earlier charges stay as they were.
  const TAX_SHARE_FROM=Date.parse("2027-01-01T00:00:00Z");
  // shortcut: annual is told by the amount (180/150 USD vs 20 USD a month); store the billing interval if prices change a lot.
  const ANNUAL_MIN_TOTAL_CENTS=6000;
  const isAnnualCharge=p=>(Number(p?.total_cents)||0)>=ANNUAL_MIN_TOTAL_CENTS;
  // 💰 Ganancias (owner, 2026-11-24): totals, months, where the money comes from and subscriptions.
  // payments: billing_payments rows with source (partner group or null); refunds carry positive
  // amounts. partners: [{name,kind}]; commissions: {earnedCents,paidCents,owedCents} already summed.
  function earningsSummary({payments=[],subscriptions=[],partners=[],commissions=null,grants=[],now=Date.now()}={}){
    const paid=p=>p?.kind==="charge"&&["completed","paid"].includes(p.status);
    const refund=p=>p?.kind==="refund"&&p.status==="approved";
    const n=v=>Number(v)||0, month=p=>String(p.occurred_at||"").slice(0,7);
    const blank=()=>({grossCents:0,taxCents:0,feeCents:0,netCents:0,refundCents:0,refundNetCents:0,charges:0,refunds:0});
    const add=(t,p)=>{
      if(paid(p)){ t.grossCents+=n(p.total_cents); t.taxCents+=n(p.tax_cents); t.feeCents+=n(p.fee_cents); t.netCents+=n(p.net_cents); t.charges++; }
      else if(refund(p)){ t.refundCents+=n(p.total_cents); t.refundNetCents+=n(p.net_cents); t.refunds++; }
    };
    const totals=blank(), months=new Map(), sources=new Map();
    const kindOf=name=>(partners||[]).find(m=>String(m.name).toLowerCase()===String(name||"").toLowerCase())?.kind;
    for(const p of payments||[]){
      if(!paid(p)&&!refund(p)) continue;
      add(totals,p);
      const m=month(p); if(/^\d{4}-\d{2}$/.test(m)){ if(!months.has(m)) months.set(m,{month:m,...blank()}); add(months.get(m),p); }
      // People from a code group that is not a partner (beta lists, prizes) count as the general public.
      const kind=kindOf(p.source), key=kind?p.source:"";
      if(!sources.has(key)) sources.set(key,{source:key,kind:kind||"publico",people:new Set(),...blank()});
      const src=sources.get(key); add(src,p); if(paid(p)&&p.user_id) src.people.add(p.user_id);
    }
    const keep=t=>t.netCents-t.refundNetCents;
    const out=t=>({...t,keepCents:keep(t)});
    const subs={active:0,trial:0,trialAnnual:0,monthly:0,annual:0,canceledThisMonth:0,pastDue:0};
    const yearly=s=>/year|anual/i.test(String(s?.product||""));
    const thisMonth=new Date(now).toISOString().slice(0,7);
    for(const s of subscriptions||[]){
      if(s?.provider&&s.provider!=="paddle") continue;
      if(s?.status==="on_trial"&&s.access==="active"){ subs.trial++; if(yearly(s)) subs.trialAnnual++; }
      else if(s?.status==="active"){ subs.active++; if(yearly(s)) subs.annual++; else subs.monthly++; }
      else if(s?.status==="past_due") subs.pastDue++;
      // Not a cancellation when the same person has another live subscription (switched plans, 2026-12-12).
      if(s?.status==="canceled"&&String(s.updated_at||"").slice(0,7)===thisMonth&&!(s.user_id&&(subscriptions||[]).some(o=>o!==s&&o?.user_id===s.user_id&&["active","on_trial","past_due"].includes(o?.status)))) subs.canceledThisMonth++;
    }
    // shortcut: fixed income uses list prices (20 USD a month, 180 USD a year); read each subscription's price if discounts become common.
    subs.recurringCents=subs.monthly*2000+Math.round(subs.annual*18000/12);
    // 🔮 If every free trial paid (owner, 2026-11-28): card trials at their plan's price, and people
    // in a code's free month (plan beta with an end date; gifts never count) at the monthly price.
    subs.trialCents=(subs.trial-subs.trialAnnual)*2000+Math.round(subs.trialAnnual*18000/12);
    subs.freeTrial=(grants||[]).filter(g=>g?.plan==="beta"&&Date.parse(g.expires_at||"")>now).length;
    subs.freeTrialCents=subs.freeTrial*2000;
    // Only people with a card count (owner, 2026-12-06): a code's free month adds nothing until they add one.
    subs.potentialCents=subs.recurringCents+subs.trialCents;
    const total=out(totals), c=commissions||{earnedCents:0,paidCents:0,owedCents:0};
    return {
      totals:{...total,commissionCents:c.earnedCents,commissionPaidCents:c.paidCents,commissionOwedCents:c.owedCents,realCents:total.keepCents-c.earnedCents},
      months:[...months.values()].sort((a,b)=>a.month.localeCompare(b.month)).map(out),
      sources:[...sources.values()].map(x=>({...out(x),people:x.people.size})).sort((a,b)=>b.grossCents-a.grossCents),
      subscriptions:subs
    };
  }
  // 🟢 En línea (owner's request 2026-11-28): who is using Mila.Desk now (seen in the last
  // PRESENCE_ONLINE_MIN minutes; it says «still here» every PRESENCE_EVERY_MIN while open) and today.
  const PRESENCE_EVERY_MIN=3, PRESENCE_ONLINE_MIN=6;
  // One Mila.Desk account = one Amazon account (owner's request 2026-11-28). link is what
  // amazon_link_check() answered; tr translates and fills {handle}. '' when nothing is blocked.
  // One computer and one person per Chrome (owner's request 2026-11-29).
  // Supabase's answer when a refresh token's session was closed from another computer.
  const closedElsewhere=code=>["refresh_token_not_found","session_not_found"].includes(String(code||""));
  // Signing in to a different account than the last one used in this Chrome.
  function otherAccountInChrome(lastEmail,email){
    const a=String(lastEmail||"").trim().toLowerCase(), b=String(email||"").trim().toLowerCase();
    return !!a&&!!b&&a!==b;
  }
  // an•••@gmail.com: enough for the owner of that account to recognize it.
  function maskEmail(email){
    const [user,domain]=String(email||"").split("@");
    return domain?`${user.slice(0,2)}•••@${domain}`:"";
  }
  function amazonLinkMessage(link,tr=(x,v)=>String(x).replace(/\{(\w+)\}/g,(m,k)=>v?.[k]??m)){
    const text=amazonLinkText(link,tr);
    return text?text+" "+tr("Si en esta computadora usan Mila.Desk dos personas, cada una debe tener su propio perfil de Chrome."):"";
  }
  function amazonLinkText(link,tr){
    const handle=String(link?.handle||"").trim();
    if(link?.status==="other") return handle
      ?tr("Esta cuenta de Mila.Desk está ligada a otra cuenta de Amazon ({handle}). Entra en Amazon con esa cuenta para usarla. Si cambiaste de cuenta de Amazon, escríbenos a milanes@mila-desk.com.",{handle})
      :tr("Esta cuenta de Mila.Desk está ligada a otra cuenta de Amazon. Entra en Amazon con esa cuenta para usarla. Si cambiaste de cuenta de Amazon, escríbenos a milanes@mila-desk.com.");
    if(link?.status==="taken") return handle
      ?tr("Esta cuenta de Amazon ({handle}) ya está ligada a otra cuenta de Mila.Desk. Cierra sesión y entra con esa cuenta. Si es un error, escríbenos a milanes@mila-desk.com.",{handle})
      :tr("Esta cuenta de Amazon ya está ligada a otra cuenta de Mila.Desk. Cierra sesión y entra con esa cuenta. Si es un error, escríbenos a milanes@mila-desk.com.");
    return "";
  }
  // Deleting the account doesn't cancel the subscription in Paddle (owner, 2026-11-28): with one
  // that can still charge, first cancel it. Same states as delete_my_account() checks.
  function subscriptionBlocksDelete(rows){
    return (Array.isArray(rows)?rows:[]).some(r=>["on_trial","trialing","active","past_due","paused"].includes(String(r?.status||"")));
  }
  function presenceSummary(rows,now=Date.now()){
    const day=new Date(now); day.setHours(0,0,0,0);
    const seen=(rows||[]).map(r=>({...r,at:Date.parse(r?.last_seen_at||"")})).filter(r=>Number.isFinite(r.at)&&r.at<=now+60000).sort((a,b)=>b.at-a.at);
    const online=seen.filter(r=>now-r.at<=PRESENCE_ONLINE_MIN*60000);
    const today=seen.filter(r=>r.at>=day.getTime());
    return {online,today,onlineCount:online.length,todayCount:today.length};
  }
  // 🟢 En línea panel (owner's request 2026-11-29): one row per person seen or signed up, with her
  // plan group, and the lists «pagan pero no entran» (Premium, PRESENCE_IDLE_DAYS+ days without
  // opening Mila.Desk) and «nunca la abrieron». overview: admin_presence_overview(); signups:
  // admin_recent_signups(); subs: admin_subscription_states(); mentors/links: Map by user_id.
  const PRESENCE_IDLE_DAYS=5;
  const PLAN_LABELS={pagando:"Pagando",prueba:"En prueba",fallido:"Pago fallido",codigo:"Código",regalo:"Regalo",gratis:"Sin Premium"};
  function onlinePeople({overview=[],signups=[],subs=[],mentors=new Map(),links=new Map(),now=Date.now()}={}){
    const seen=new Map((overview||[]).filter(o=>o?.user_id).map(o=>[o.user_id,o]));
    const sign=new Map((signups||[]).filter(r=>r?.user_id).map(r=>[r.user_id,r]));
    const sub=new Map((subs||[]).filter(r=>r?.user_id).map(r=>[r.user_id,r]));
    const rows=[];
    for(const id of new Set([...seen.keys(),...sign.keys()])){
      const o=seen.get(id), r=sign.get(id)||{}, st=String(sub.get(id)?.status||"");
      const at=Date.parse(o?.last_seen_at||""), seenAt=Number.isFinite(at)&&at<=now+60000?at:null;
      const active=!!r.plan&&(!r.expires_at||Date.parse(r.expires_at)>now);
      const plan=st==="active"?"pagando":["on_trial","trialing"].includes(st)?"prueba":st==="past_due"?"fallido"
        :!active?"gratis":r.source==="licencia"?"pagando":r.source==="admin"?"regalo":"codigo";
      const premium=plan!=="gratis";
      // until: renewal, end of trial or of the grace days (subscription), or end of the gift/code (owner 2026-12-14).
      const untilRaw=["pagando","prueba","fallido"].includes(plan)&&sub.get(id)?.access_until?sub.get(id).access_until:r.expires_at;
      const untilMs=Date.parse(untilRaw||""), until=Number.isFinite(untilMs)?untilMs:null;
      rows.push({user_id:id,username:r.username||o?.username||"",plan,premium,until,at:seenAt,version:o?.version||"",
        online:seenAt!==null&&now-seenAt<=PRESENCE_ONLINE_MIN*60000,
        visitsToday:Number(o?.visits_today)||0,visitsWeek:Number(o?.visits_week)||0,visitsTotal:Number(o?.visits_total)||0,
        mentor:mentors?.get?.(id)||"",handle:links?.get?.(id)?.handle||"",createdAt:r.created_at||null,
        isNew:now-Date.parse(r.created_at||"")<8*864e5, // 7 days or less since she signed up (owner 2026-12-15)
        idle:premium&&(seenAt===null||now-seenAt>PRESENCE_IDLE_DAYS*864e5),never:seenAt===null});
    }
    return rows.sort((a,b)=>(b.online-a.online)||((b.at??-1)-(a.at??-1))||String(a.username).localeCompare(String(b.username)));
  }
  // A person's storefront on Amazon (the handle saved when she linked her Amazon account).
  const storefrontUrl=h=>{ const v=String(h||"").trim(); return /^[A-Za-z0-9._-]{1,80}$/.test(v)?"https://www.amazon.com/shop/"+v:""; };
  // Pages of the extension call this once: «still here» now, every few minutes and when the tab
  // comes back, only while it is visible. The service worker sends it (MILA_PRESENCE).
  function presenceStart(){
    if(typeof document==="undefined"||!globalThis.chrome?.runtime?.sendMessage) return;
    const ping=()=>{ if(document.hidden) return; try{ Promise.resolve(chrome.runtime.sendMessage({type:"MILA_PRESENCE"})).catch(()=>{}); }catch{} };
    ping(); setInterval(ping,PRESENCE_EVERY_MIN*60000); document.addEventListener("visibilitychange",ping);
  }
  // 📊 Usos (owner, 2026-12-01): how many times each part of Mila.Desk is used, per day, for the
  // admin panel. Only a short name per click («popup:openCreator»); never the time, text or page.
  // The service worker adds them up and sends them together (MILA_USE, usage_track).
  const USE_KEY=/^[a-z]{2,12}:[A-Za-z0-9_.-]{1,60}$/;
  function useKey(group,id){
    const v=String(id||"").replace(/\.html$/,"").replace(/[^A-Za-z0-9_.-]+/g,"-").replace(/^[-.]+|[-.]+$/g,"").slice(0,60);
    const k=`${String(group||"")}:${v}`;
    return v&&USE_KEY.test(k)?k:"";
  }
  // Only the clicks the owner wants to see (owner, 2026-12-05): opening the Área de trabajo, analyzing,
  // results, asking Mila, opening each Kit tool and its main button, the chat tools and buying.
  const USE_WANTED=new Set(["popup:openArea","popup:analyze","popup:analyzeUpdate","popup:view-results","popup:viewLatest","area:area-results",
    "kit:campanas","kit:mensajes","kit:buscar","kit:compras","kit:hospital","kit:pinterest","kit:descargar","kit:kit",
    "kit:campanas.run","kit:mensajes.send","kit:hospital.run","kit:hospital.aiRun",
    "cc:saved-messages","cc:chat-collab","cc:read-later","popup:accessRedeemBtn","popup:accessBuyMonthly","popup:accessBuyAnnual"]);
  const useWanted=k=>USE_WANTED.has(k)||/(^|[:.])mila-help-btn$/.test(String(k||""));
  function useTrack(group,id){
    const k=useKey(group,id);
    if(!k||!useWanted(k)||!globalThis.chrome?.runtime?.sendMessage) return;
    try{ Promise.resolve(chrome.runtime.sendMessage({type:"MILA_USE",tool:k})).catch(()=>{}); }catch{}
  }
  // The name of what was clicked on a Mila.Desk page: its id, its tab (data-view / data-area /
  // data-link / data-online), or '' for clicks that aren't on a button.
  function usePageName(target){
    const b=target?.closest?.("button,a,[role=button],summary,select,input[type=checkbox]");
    if(!b) return "";
    const d=b.dataset||{};
    return b.id||(d.view&&"view-"+d.view)||(d.area&&"area-"+d.area)||(d.link&&"link-"+d.link)||(d.online&&"online-"+d.online)||(d.filter&&"filter-"+d.filter)||"";
  }
  // Inside Amazon: only what Mila.Desk put on the page (ids and classes «mila-…»), named by its own
  // id or class, or by the Mila.Desk block around it. '' for Amazon's own buttons.
  function useAmazonName(target){
    const b=target?.closest?.("button,a,[role=button],summary,select,input[type=checkbox]");
    if(!b) return "";
    const cls=el=>[...(el?.classList||[])].find(c=>/^mila-/.test(c)&&c!=="mila-dk")||"";
    let own=b.closest('[id^="mila-"],[class*="mila-"]');
    while(own&&(own===document.documentElement||own===document.body||!(String(own.id).startsWith("mila-")||cls(own)))) own=own.parentElement?.closest('[id^="mila-"],[class*="mila-"]');
    if(!own) return "";
    const name=(String(b.id).startsWith("mila-")&&b.id)||cls(b)||(String(own.id).startsWith("mila-")&&own.id)||cls(own);
    return name.replace(/^mila-/,"");
  }
  // Counts clicks on an extension page (group «popup», «kit»…) or, with group «amazon», on Mila.Desk's
  // pieces inside Amazon («cc» in Creator Connections, «vi» for Video Intelligence).
  function useWatch(group,prefix=""){
    if(typeof document==="undefined") return;
    if(prefix) useTrack(group,prefix);
    document.addEventListener("click",e=>{
      if(group!=="amazon"){ const n=usePageName(e.target); if(n) useTrack(group,prefix?prefix+"."+n:n); return; }
      const n=useAmazonName(e.target); if(!n) return;
      useTrack(location.hostname.startsWith("affiliate-program")?"cc":/^vi-/.test(n)?"vi":"amazon",n);
    },true);
  }
  // For the admin panel: where a count comes from, and a readable name for it.
  const USE_GROUPS={popup:"Pop-up",area:"Área de trabajo",kit:"Kit Premium",amazon:"En Amazon",cc:"En Creator Connections",vi:"Video Intelligence"};
  const USE_NAMES={
    kit:{campanas:"Campañas para mis videos",mensajes:"Escribir a marcas",buscar:"Filtrar campañas",compras:"Lo que ya compré",hospital:"Hospital de videos",pinterest:"Pinterest",descargar:"Descargar mis videos",kit:"Mi media kit",tienda:"Mi tienda",ventas:"Ventas"},
    popup:{settingsBtn:"Configuración (tuerca)",openCreator:"Abrir Creator Connections",openStorefront:"Abrir mi storefront",openCreatorHub:"Abrir Creator Hub",openEarnings:"Abrir Ganancias",openArea:"Abrir Área de trabajo",openGuide:"Guía de uso",
      analyze:"Análisis completo",analyzeUpdate:"Actualizar conversaciones",viewLatest:"Ver resultados",openVideoCampaigns:"Campañas para mis videos",openOutreach:"Escribir a marcas",openCampaignFilter:"Filtrar campañas",
      openOrders:"Lo que ya compré",openHospital:"Hospital de videos",openDownloads:"Descargar mis videos",openPinterest:"Pinterest",openMediaKit:"Mi media kit",refreshResults:"Actualizar datos",
      addFreeSample:"Agregar marca a Free Samples",savedMsgAdd:"Agregar mensaje predeterminado",accessBuyMonthly:"Comprar mensual",accessBuyAnnual:"Comprar anual",accessRedeemBtn:"Activar código",
      exportBackup:"Exportar respaldo",importBackup:"Importar respaldo",tasksShareWhatsapp:"Compartir pendientes por WhatsApp",whatsNewAll:"Novedades",
      "view-analysis":"Pestaña Analizar","view-results":"Pestaña Resultados","view-collab":"Pestaña Colaboraciones","view-samples":"Pestaña Free Samples","view-tasks":"Pestaña Pendientes","view-kit":"Pestaña Kit de trabajo"},
    area:{"area-analysis":"Analizar","area-results":"Resultados","area-collab":"Colaboraciones","area-samples":"Free Samples","area-tasks":"Pendientes","area-data":"Configuración (tuerca)",
      "link-openCreator":"Acceso: Creator Connections","link-openStorefront":"Acceso: Mi storefront","link-openCreatorHub":"Acceso: Creator Hub","link-openEarnings":"Acceso: Ganancias"}
  };
  function useLabel(tool){
    const [g,...rest]=String(tool||"").split(":"), id=rest.join(":");
    if(g==="kit"){ const [page,...btn]=id.split("."), name=USE_NAMES.kit[page]||page; return btn.length?`${name} · ${btn.join(".")}`:`${name} (abrir)`; }
    if(g==="area"&&/^area-.+/.test(id)&&!USE_NAMES.area[id]){ const page=id.slice(5).replace(/\.html$/,""); return USE_NAMES.kit[page]||page; }
    return USE_NAMES[g]?.[id]||id.replace(/([a-z])([A-Z])/g,"$1 $2").replace(/[-_]+/g," ");
  }
  // CSV of the payments for the accountant (dates in UTC, amounts in USD).
  function earningsCsv(payments){
    const q=v=>{ let t=String(v??""); if(/^[=+\-@]/.test(t)) t="'"+t; // no spreadsheet formulas from labels
      return /[",\n]/.test(t)?'"'+t.replace(/"/g,'""')+'"':t; };
    const usd=c=>(Number(c||0)/100).toFixed(2);
    const rows=[["fecha","tipo","estado","moneda","total","impuesto","comision_paddle","neto","origen","id"]];
    for(const p of payments||[]) rows.push([String(p.occurred_at||"").slice(0,19).replace("T"," "),p.kind==="refund"?"reembolso":p.kind==="charge"?"cobro":p.kind,p.status,p.currency,usd(p.total_cents),usd(p.tax_cents),usd(p.fee_cents),usd(p.net_cents),p.source||"público",p.external_id]);
    return rows.map(r=>r.map(q).join(",")).join("\n")+"\n";
  }
  // The day (YYYY-MM-DD) of the first paid charge among a partner's payments, or null. A 0 USD
  // charge (the start of a free trial) does not count.
  function firstPaidCharge(payments){
    let first=null;
    for(const p of payments||[]){
      const at=Date.parse(p?.occurred_at||"");
      if(p?.kind==="charge"&&["completed","paid"].includes(p.status)&&Number(p.total_cents)>0&&Number.isFinite(at)&&(first===null||at<first)) first=at;
    }
    return first===null?null:new Date(first).toISOString().slice(0,10);
  }
  // from (mentors.commission_from): charges before it earn nothing; null = commissions on pause (owner, 2026-12-11).
  function mentorCommissions({payments=[],payouts=[],now=Date.now(),kind="mentora",from}={}){
    const influencer=kind==="influencer";
    if(kind==="mila") payments=[]; // the owner's own group earns no commission
    if(from===null) payments=[];
    else if(from!==undefined) payments=(payments||[]).filter(p=>p?.kind!=="charge"||Date.parse(p.occurred_at||"")>=Date.parse(from));
    const refunded=new Map();
    for(const p of payments||[]) if(p?.kind==="refund"&&p.status==="approved"&&p.transaction_id)
      refunded.set(p.transaction_id,(refunded.get(p.transaction_id)||0)+Math.max(0,Number(p.net_cents)||0));
    const charges=(payments||[]).filter(p=>p?.kind==="charge"&&["completed","paid"].includes(p.status)&&Number.isFinite(Date.parse(p.occurred_at||"")))
      .sort((a,b)=>Date.parse(a.occurred_at)-Date.parse(b.occurred_at));
    // Influencer: only each person's first charge counts (a later one never replaces it).
    const firstOf=new Map();
    for(const p of charges) if(p.user_id&&!firstOf.has(p.user_id)) firstOf.set(p.user_id,p.external_id);
    const months=new Map(), pending=[]; let pendingCents=0, pendingCount=0;
    for(const p of charges){
      if(influencer&&(!p.user_id||firstOf.get(p.user_id)!==p.external_id)) continue;
      const at=Date.parse(p.occurred_at);
      const net=Math.max(0,(Number(p.net_cents)||0)-(refunded.get(p.external_id)||0));
      const annual=isAnnualCharge(p);
      const type=influencer?(annual?"primero_anual":"primero"):annual?"anual":"mensual";
      // Her share of the tax (a part refund refunds its part of the tax too).
      const tax=at<TAX_SHARE_FROM||!net?0:Math.round(Math.max(0,Number(p.tax_cents)||0)*net/Math.max(net,Number(p.net_cents)||0));
      const cut=type==="mensual"?Math.round((net-tax)*COMMISSION_RATE):Math.max(0,FIXED_COMMISSION_CENTS[type]-Math.round(tax/2));
      if(now<at+COMMISSION_HOLD_DAYS*864e5){
        pendingCents+=net; pendingCount++;
        pending.push({user_id:p.user_id||null,type,occurred_at:p.occurred_at,releaseAt:new Date(at+COMMISSION_HOLD_DAYS*864e5).toISOString(),netCents:net,
          estimateCents:!net?0:cut});
        continue;
      }
      if(!net) continue;
      const key=new Date(at).toISOString().slice(0,7);
      const m=months.get(key)||{month:key,netCents:0,taxCents:0,students:new Set(),fixedCents:0,fixedCount:0,items:[]};
      if(type==="mensual"){ m.netCents+=net; m.taxCents+=tax; if(p.user_id) m.students.add(p.user_id); }
      else { m.fixedCents+=cut; m.fixedCount++; }
      m.items.push({user_id:p.user_id||null,type,occurred_at:p.occurred_at,netCents:net,taxCents:tax,commissionCents:cut});
      months.set(key,m);
    }
    const list=[...months.values()].sort((a,b)=>a.month.localeCompare(b.month)).map(m=>{
      return {month:m.month,students:m.students.size,netCents:m.netCents,rate:m.students.size?COMMISSION_RATE:0,fixedCount:m.fixedCount,fixedCents:m.fixedCents,
        taxCents:m.taxCents,commissionCents:Math.round((m.netCents-m.taxCents)*COMMISSION_RATE)+m.fixedCents,items:m.items};
    });
    const earnedCents=list.reduce((t,m)=>t+m.commissionCents,0);
    const paidCents=(payouts||[]).reduce((t,p)=>t+Math.max(0,Number(p?.amount_cents)||0),0);
    const owedCents=earnedCents-paidCents;
    const pendingEstimateCents=pending.reduce((t,p)=>t+p.estimateCents,0);
    return {months:list,pending,pendingCents,pendingCount,pendingEstimateCents,earnedCents,paidCents,owedCents,canPay:owedCents>=COMMISSION_MIN_CENTS};
  }
  // Days left of a student's free time (beta code or the 14-day trial); null when not known.
  function freeDaysLeft(row,now=Date.now()){
    // A trial's access_until carries one extra day of margin (billing-webhook paddleAccess).
    const trial=row?.sub_status==="on_trial", until=Date.parse(trial?row?.sub_access_until||"":row?.plan_expires_at||"")-(trial?864e5:0);
    return Number.isFinite(until)?Math.max(0,Math.ceil((until-now)/864e5)):null;
  }
  // A partner's own panel (2026-11-21): what happened with her students, newest first. Rows come
  // from my_partner_panel(): students {id,username,code,redeemed_at,sub_status,sub_since,
  // sub_access_until}, payments {id,student,kind,status,total_cents,occurred_at}, payouts {amount_cents,paid_at}.
  function partnerActivity({students=[],payments=[],payouts=[]}={}){
    const who=new Map((students||[]).map(s=>[s.id,s.username||tr("Sin usuario")]));
    const usd=c=>"$"+((Number(c)||0)/100).toFixed(2);
    const out=[];
    for(const s of students||[]){
      const name=s.username||tr("Sin usuario");
      if(s.redeemed_at) out.push({at:s.redeemed_at,type:"codigo",text:tr("{name} canjeó tu código {code}",{name:name,code:s.code||""})});
      if(s.sub_since) out.push({at:s.sub_since,type:"suscripcion",text:tr("{name} empezó su suscripción",{name:name})});
      if(s.sub_status==="canceled"&&s.sub_access_until) out.push({at:s.sub_access_until,type:"cancelo",text:tr("{name} canceló su suscripción",{name:name})});
    }
    for(const p of payments||[]){
      const name=who.get(p.student)||tr("Una persona");
      if(p.kind==="charge"&&["completed","paid"].includes(p.status)) out.push({at:p.occurred_at,type:"pago",text:tr("{name} pagó {amount}",{name:name,amount:usd(p.total_cents)})});
      else if(p.kind==="refund"&&p.status==="approved") out.push({at:p.occurred_at,type:"reembolso",text:tr("{name} recibió un reembolso de {amount}",{name:name,amount:usd(p.total_cents)})});
    }
    for(const p of payouts||[]) out.push({at:p.paid_at,type:"te_pagamos",text:tr("Te pagamos {amount}",{amount:usd(p.amount_cents)})});
    return out.filter(e=>Number.isFinite(Date.parse(e.at||""))).sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));
  }
  // A list for Excel or Google Sheets. Quotes the label, which the admin types freely.
  function codeBatchCsv(codes,{label="",days=null,until=""}={}){
    const q=v=>{ const s=String(v??""); return /[",\n;]/.test(s)||/^[=+\-@]/.test(s)?'"'+s.replace(/^([=+\-@])/,"'$1").replace(/"/g,'""')+'"':s; };
    return ["Código,Nombre,Días de acceso,Canjear antes del",...(codes||[]).map(c=>[c,label,days??"Sin fin",until||""].map(q).join(","))].join("\r\n")+"\r\n";
  }

  // Access state from my_access() in Supabase: {active, plan, source, expires_at}.
  // Labels without «Plan» (owner's request 2026-11-22): there is no beta any more; a code's free month is a free trial.
  const ACCESS_PLAN_LABELS={admin:"Administrador",premium:"Premium",beta:"Prueba gratis",regalo:"Regalo"};
  function normalizeAccess(raw){
    const plan=Object.prototype.hasOwnProperty.call(ACCESS_PLAN_LABELS,raw?.plan)?raw.plan:null;
    const expiresAt=raw?.expires_at&&!isNaN(Date.parse(raw.expires_at))?new Date(raw.expires_at).toISOString():null;
    return {active:!!plan&&raw?.active===true,plan,source:raw?.source?String(raw.source):null,expiresAt,noTrial:raw?.no_trial===true};
  }
  function describeAccess(access, now=Date.now()){
    const a=normalizeAccess({...access,expires_at:access?.expiresAt??access?.expires_at});
    if(!a.plan) return tr("Gratis");
    const label=tr(ACCESS_PLAN_LABELS[a.plan]);
    if(a.plan==="admin") return label+tr(" · acceso completo");
    if(a.source==="licencia"&&a.active) return label+tr(" · suscripción activa");
    const date=iso=>{ const ms=Date.parse(iso); return formatShortDateEs(ms)+" "+new Date(ms).getFullYear(); };
    if(!a.active) return label+tr(" · venció el ")+date(a.expiresAt);
    return label+(a.expiresAt?tr(" · hasta el ")+date(a.expiresAt):tr(" · sin fecha de fin"));
  }
  // Authorship mark: see LICENSE.txt and SEGURIDAD.md.
  const ORIGIN="Mila.Desk (c) 2026 Jhoun Milanes (Milanes Production). MD-ORIGIN-7F3A91C2";
  // First letter of the username, for the round mark in the popup header.
  function profileInitial(name){
    const first=Array.from(String(name||"").trim())[0];
    return first?first.toLocaleUpperCase():"";
  }
  // Short label beside the username. An access that ended counts as the free plan.
  // trial: a paid subscription still in its free days (Paddle on_trial) also reads «Prueba gratis».
  // 🎁 «7 días gratis» (owner, 2026-12-02): shown to someone who never had Premium in any form.
  // shortcut: guessed from this account only; the server (reserve_trial) still has the last word,
  // e.g. when the same Amazon account already used a trial with another email.
  function trialOffer(access,signedIn){
    if(!signedIn) return true;
    const a=access||{};
    // no_trial (my_access): a gift, free code or subscription before, even if removed (owner 2026-12-14).
    return !a.active&&!a.plan&&!a.noTrial;
  }
  function accessPlanLabel(access,{trial=false}={}){
    const a=normalizeAccess({...access,expires_at:access?.expiresAt??access?.expires_at});
    if(!a.active) return tr("Gratis");
    if(a.plan==="premium"&&trial) return tr("Prueba gratis");
    return tr(ACCESS_PLAN_LABELS[a.plan]);
  }
  // Messages for redeem_access_code() answers.
  function redeemMessage(result){
    // Mentor code that asks for a card (2026-11-19): the payment page opens next.
    if(result?.ok&&result.card) return tr("Código aceptado. Ahora se abre la página de pago: pon tu tarjeta para empezar tu prueba gratis. Hoy no se te cobra nada.");
    if(result?.ok) return result.kept?tr("Código aceptado. Ya tenías un acceso igual o más largo; lo conservas."):tr("¡Listo! Acceso activado.");
    return ({invalid:tr("Ese código no existe o está desactivado."),expired:tr("Ese código ya no se puede usar (venció)."),
      already_used:tr("Ya usaste este código."),exhausted:tr("Ese código ya alcanzó su límite de usos."),
      // One free access per person (owner's decision, 2026-11-15); the code stays unused.
      has_access:tr("Ya tienes acceso Premium. Este código no hace falta: guárdalo para otra persona."),
      had_free:tr("Esta cuenta ya usó su acceso gratis (un código, la prueba gratis o un regalo). Los códigos son para cuentas que nunca lo han tenido."),
      prize_used:tr("Ya canjeaste un código de premio antes.")})[result?.reason]||tr("No se pudo activar el código.");
  }

  // Suggestions and bug reports (25.35.0). Only the version and a short browser label go
  // with the message, and only if the creator leaves the box checked.
  const FEEDBACK_LIMITS=Object.freeze({min:5,max:2000});
  function feedbackBrowser(userAgent,platform){
    const ua=String(userAgent||"");
    const found=[["Edge",/Edg\/(\d+)/],["Opera",/OPR\/(\d+)/],["Chrome",/Chrome\/(\d+)/]].map(([name,re])=>{const m=ua.match(re);return m?name+" "+m[1]:"";}).find(Boolean);
    const browser=found||"Navegador";
    const p=String(platform||"").trim()||(/Mac OS X/.test(ua)?"macOS":/Windows/.test(ua)?"Windows":/CrOS/.test(ua)?"ChromeOS":/Linux/.test(ua)?"Linux":"");
    return (p?browser+" · "+p:browser).slice(0,300);
  }
  function feedbackCheck(text){
    const n=String(text||"").trim().length;
    if(n<FEEDBACK_LIMITS.min) return  tr("Escribe un poco más para que podamos entenderlo.");
    if(n>FEEDBACK_LIMITS.max) return  tr("El mensaje es muy largo (máximo 2000 caracteres).");
    return "";
  }
  function feedbackMessage(result){
    if(result?.ok) return  tr("¡Gracias! Lo recibimos y lo revisaremos.");
    return ({limit:tr("Ya enviaste 5 mensajes hoy. Inténtalo mañana o escríbenos a milanes@mila-desk.com."),
      too_short:tr("Escribe un poco más para que podamos entenderlo."),too_long:tr("El mensaje es muy largo (máximo 2000 caracteres).")})[result?.reason]||tr("No se pudo enviar. Inténtalo más tarde.");
  }


  // «¿Qué se vendió?» (owner's method, 25.25.0): Amazon hides which product sold at low
  // volume, so it is deduced from the day's totals and the known products' price and
  // onsite commission range. Only what the reports page shows is read.
  function parseReportMoney(text){
    const t=String(text||"").trim();
    if(!t||t==="-") return null;
    const n=Number(t.replace(/[~$,\s]/g,""));
    return Number.isFinite(n)?n:null;
  }
  // One row of the report's daily table. Amazon has shown two layouts, told apart by their
  // shape and not by language: date, clicks, shipped, returned, revenue, earnings, bonus;
  // or date, clicks, ordered, conversion %, ordered revenue, shipped, returned, revenue,
  // earnings, bonus. Any other table's row gives null.
  function parseSalesRow(cells){
    if(!Array.isArray(cells)||cells.length<7) return null;
    const c=cells.map(x=>String(x||"").trim());
    if(!/^\d{4}-\d{2}-\d{2}$/.test(c[0])) return null;
    const int=t=>{ const n=Number(t.replace(/[~,\s]/g,"")); return t===""||t==="-"||!Number.isInteger(n)?null:n; };
    const wide=c.length>=10&&/%$|^-$/.test(c[3]);
    const [shipped,returned,revenue,earnings]=wide?[5,6,7,8]:[2,3,4,5];
    if(!/^[~\s]*\$|^-$/.test(c[revenue])||!/^[~\s]*\$|^-$/.test(c[earnings])) return null;
    return {date:c[0],clicks:int(c[1]),shipped:int(c[shipped]),returned:int(c[returned]),revenue:parseReportMoney(c[revenue]),earnings:parseReportMoney(c[earnings]),estimated:[1,shipped,returned,revenue,earnings].some(i=>c[i].includes("~"))};
  }
  // Creator Connections earnings per day, from the chart of the reports' «Resumen» tab
  // (sales-chart-hook.js). Amazon does not say which product they came from.
  function normalizeCcDays(list){
    const out={};
    for(const d of Array.isArray(list)?list.slice(0,400):[]){
      const date=String(d?.date||""), e=Number(d?.earnings);
      if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(e)||e<0||e>100000) continue;
      out[date]=Math.round(e*100)/100;
    }
    return out;
  }
  function mergeCcDays(previous,days,keep=120){
    const merged={...(previous||{}),...(days||{})};
    return Object.fromEntries(Object.entries(merged).sort((a,b)=>b[0].localeCompare(a[0])).slice(0,keep));
  }
  // Adds ccEarnings to the days of the «Comisiones» table, and a day of its own for a
  // date that only the chart has.
  function withCcEarnings(days,cc){
    const byDate=new Map((Array.isArray(days)?days:[]).filter(d=>d?.date).map(d=>[d.date,{...d}]));
    for(const [date,earnings] of Object.entries(cc||{})){
      if(!(Number(earnings)>0)&&!byDate.has(date)) continue;
      const day=byDate.get(date)||{date,clicks:null,shipped:null,returned:null,revenue:null,earnings:null,ccOnly:true};
      day.ccEarnings=Number(earnings);
      byDate.set(date,day);
    }
    return [...byDate.values()];
  }
  // Only days with a likely product are shown (owner's decision, 2026-11-07).
  function identifiedSalesDays(days){
    return (Array.isArray(days)?days:[]).filter(d=>d?.result?.status==="seguro"||d?.result?.status==="probable");
  }
  function mergeSalesDays(previous,days,keep=120){
    const merged={...(previous||{})};
    for(const d of days||[]) if(d?.date) merged[d.date]=d;
    return Object.fromEntries(Object.entries(merged).sort((a,b)=>b[0].localeCompare(a[0])).slice(0,keep));
  }
  // Products Mila.Desk knows for «¿Qué se vendió?». Video Intelligence's lookups are
  // removed 14 days after they were saved, which left almost nothing to compare with
  // (owner's report, 2026-11-10: "solo me aparece un resultado"). So the facts are also
  // kept apart, in milaVi:user:<id>:salesProducts (180 days), and products with a
  // price history count too (title unknown, prices from the history).
  const SALES_PRODUCTS_KEEP_MS=180*24*60*60*1000, SALES_PRODUCTS_MAX=3000;
  const salesProductsKey=userId=>`milaVi:user:${userId}:salesProducts`;
  function salesCatalog(entries,userId,now=Date.now()){
    const byAsin=new Map(), prefix=`milaVi:user:${userId}:lookup:v6:`;
    for(const [key,value] of Object.entries(entries||{})){
      if(!key.startsWith(prefix)) continue;
      const asin=key.slice(prefix.length).split(":")[0], data=value?.data||{}, p=data.placement||{};
      if(!/^[A-Z0-9]{10}$/.test(asin)) continue;
      const known=byAsin.get(asin)||{asin,title:"",price:null,range:null,savedAt:0};
      if(!known.title&&p.title) known.title=String(p.title);
      const saved=Number(value?.savedAt)||0;
      const price=Number(data.price??p.price);
      if(price>0&&saved>=known.savedAt){ known.price=price; known.savedAt=saved; }
      const range=onsiteRateRange(data.basePercent,p.crumbs);
      if(range) known.range=range;
      byAsin.set(asin,known);
    }
    const stored=entries?.[salesProductsKey(userId)]?.products;
    for(const s of Object.values(stored&&typeof stored==="object"?stored:{})){
      if(!/^[A-Z0-9]{10}$/.test(String(s?.asin||""))||now-(Number(s.seenAt)||0)>SALES_PRODUCTS_KEEP_MS) continue;
      const known=byAsin.get(s.asin);
      if(!known){ byAsin.set(s.asin,{asin:s.asin,title:String(s.title||""),price:Number(s.price)>0?Number(s.price):null,range:s.range||null,savedAt:0}); continue; }
      if(!known.title&&s.title) known.title=String(s.title);
      if(!(known.price>0)&&Number(s.price)>0) known.price=Number(s.price);
      if(!known.range&&s.range) known.range=s.range;
    }
    for(const key of Object.keys(entries||{})){
      const m=key.match(/^milaVi:price:com:([A-Z0-9]{10})$/);
      if(m&&!byAsin.has(m[1])&&Array.isArray(entries[key]?.obs)&&entries[key].obs.length) byAsin.set(m[1],{asin:m[1],title:"",price:null,range:null,savedAt:0});
    }
    return [...byAsin.values()].map(({savedAt,...x})=>({...x,history:entries?.[`milaVi:price:com:${x.asin}`]?.obs||[]}));
  }
  // A product of the creator's videos from public facts (title, price and categories of
  // Mila.Desk's shared cache) and, when known, the creator's standard rate for it.
  function salesProductFromFacts(asin,facts,baseRate){
    if(!/^[A-Z0-9]{10}$/.test(String(asin||""))) return null;
    const price=Number(facts?.price);
    const range=baseRate!=null&&Number(baseRate)>0?onsiteRateRange(Math.round(Number(baseRate)*10000)/100,facts?.crumbs):null;
    return {asin,title:String(facts?.title||"").slice(0,300),price:price>0?Math.round(price*100)/100:null,range};
  }
  // Fills the catalog with more products: new ones are added (with their price
  // history), known ones only get what they lacked.
  function addSalesProducts(catalog,extra,entries){
    const byAsin=new Map((catalog||[]).map(p=>[p.asin,{...p}]));
    for(const e of extra||[]){
      if(!e?.asin) continue;
      const known=byAsin.get(e.asin);
      if(!known){ byAsin.set(e.asin,{asin:e.asin,title:e.title||"",price:e.price||null,range:e.range||null,history:entries?.[`milaVi:price:com:${e.asin}`]?.obs||[]}); continue; }
      if(!known.title&&e.title) known.title=e.title;
      if(!(known.price>0)&&e.price>0) known.price=e.price;
      if(!known.range&&e.range) known.range=e.range;
    }
    return [...byAsin.values()];
  }
  // The list kept apart: what is known now (title, price, commission range) replaces
  // what was kept; gaps keep the older value. Old and extra entries are dropped.
  function keepSalesProducts(stored,products,now=Date.now()){
    const out={};
    for(const s of Object.values(stored&&typeof stored==="object"?stored:{})) if(/^[A-Z0-9]{10}$/.test(String(s?.asin||""))&&now-(Number(s.seenAt)||0)<=SALES_PRODUCTS_KEEP_MS) out[s.asin]=s;
    for(const p of products||[]){
      if(!/^[A-Z0-9]{10}$/.test(String(p?.asin||""))) continue;
      const title=String(p.title||"").slice(0,300), price=Number(p.price)>0?Math.round(Number(p.price)*100)/100:null, range=p.range&&Number.isFinite(p.range.min)&&Number.isFinite(p.range.max)?{min:p.range.min,max:p.range.max,exact:!!p.range.exact}:null;
      if(!title&&!price&&!range) continue;
      const old=out[p.asin]||{};
      out[p.asin]={asin:p.asin,title:title||old.title||"",price:price??old.price??null,range:range||old.range||null,seenAt:now};
    }
    return Object.fromEntries(Object.entries(out).sort((a,b)=>(b[1].seenAt||0)-(a[1].seenAt||0)).slice(0,SALES_PRODUCTS_MAX));
  }
  // Amazon's report grouped by «Producto vinculado» (new in Nov 2026, owner's report 2026-11-22):
  // the products people clicked from the creator's content, with clicks. A row is read from its
  // product link (/gp/product/ or /dp/ + ASIN) and the clicks cell next to the title. Amazon hides
  // each product's sales for low volumes, so only the product and its clicks are kept.
  // «¿Qué se vendió?» is turned off for now (owner's request 2026-11-22: still too many wrong
  // guesses). Set to true to bring back the reports button, its setting and the page.
  // 💵 Mis ganancias (owner's request 2026-12-10): what Amazon's own reports give, per day and store
  // (Asociados and On-site, the «onamz…» store) plus Creator Connections per month (its days come as 0;
  // only the month total is real, seen 2026-12-10). Which product sold is not given for few sales.
  const EARN_DAY=864e5;
  const earnDay=ms=>{ const d=new Date(ms); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`; };
  const earnMs=day=>{ const [y,m,d]=String(day).split("-").map(Number); return new Date(y,(m||1)-1,d||1).getTime(); };
  const earnNum=v=>{ const n=Number(String(v??"").replace(/[^0-9.-]/g,"")); return Number.isFinite(n)?Math.round(n*100)/100:0; };
  // [from,to] in pieces of at most `size` days (one report request each).
  function earningsChunks(from,to,size=90){
    const out=[]; let a=earnMs(from); const end=earnMs(to);
    while(a<=end&&out.length<60){ const b=Math.min(end,a+(size-1)*EARN_DAY); out.push([earnDay(a),earnDay(b)]); a=b+EARN_DAY; }
    return out;
  }
  // Calendar months touching [from,to] → [["2026-11","2026-11-01","2026-11-30"], …].
  function earningsMonths(from,to){
    const out=[]; let [y,m]=String(from).split("-").map(Number); const [ty,tm]=String(to).split("-").map(Number);
    while((y<ty||(y===ty&&m<=tm))&&out.length<60){
      const last=new Date(y,m,0).getDate(), mm=String(m).padStart(2,"0");
      out.push([`${y}-${mm}`,`${y}-${mm}-01`,`${y}-${mm}-${String(last).padStart(2,"0")}`]);
      if(++m>12){ m=1; y++; }
    }
    return out;
  }
  // One day of the commission report → {e: net earnings (shipped minus returned), c: clicks, i: items, r: returned}.
  function earningsDayRow(rec){
    const e=rec?.total_earnings_with_hva??rec?.total_earnings;
    return {e:earnNum(e),c:earnNum(rec?.clicks),i:earnNum(rec?.shipped_items),r:earnNum(rec?.returned_items)};
  }
  // New pull joined with what was saved: newer days and months win; products are the newest list.
  function earningsMerge(saved,pulled,now=Date.now()){
    const old=isPlainObject(saved)?saved:{}, add=isPlainObject(pulled)?pulled:{};
    const stores={};
    for(const name of new Set([...Object.keys(old.stores||{}),...Object.keys(add.stores||{})]))
      stores[name]={onsite:/^onamz/i.test(name),days:{...(old.stores?.[name]?.days||{}),...(add.stores?.[name]?.days||{})}};
    const from=[old.from,add.from].filter(Boolean).sort()[0]||"";
    // Creator Connections by day (since 2026-12-10); a pull by day drops the old month totals so nothing counts twice.
    const dayKeys=o=>Object.keys(o||{}).some(k=>k.length===10);
    const oldCc=dayKeys(add.cc)?Object.fromEntries(Object.entries(old.cc||{}).filter(([k])=>k.length===10)):(old.cc||{});
    // Bounties (owner 2026-12-11) per store and day, apart from the commissions.
    const bounty={};
    for(const name of new Set([...Object.keys(old.bounty||{}),...Object.keys(add.bounty||{})])) bounty[name]={...(old.bounty?.[name]||{}),...(add.bounty?.[name]||{})};
    const hasBounty=!!(old.bounty||add.bounty);
    // Pay per click (Sponsored) by period «from..to», the way Amazon gives it (owner 2026-12-24).
    // From before stay only today's and the whole months: the other periods move every day.
    const today=earnDay(now), stays=k=>{ const [f,t]=k.split(".."); return t>=today||(f.endsWith("-01")&&earningsMonths(f,f)[0]?.[2]===t); };
    const ppc=old.ppc||add.ppc?{...Object.fromEntries(Object.entries(old.ppc||{}).filter(([k])=>stays(k))),...(add.ppc||{})}:null;
    return {at:now,from,...(ppc?{ppc}:{}),...(hasBounty?{bounty,bountyOk:!!(add.bountyOk||old.bountyOk)}:{}),stores,cc:{...oldCc,...(add.cc||{})},
      blocked:Array.isArray(add.blocked)?add.blocked:(old.blocked||[]),
      products:Array.isArray(add.products)&&add.products.length?add.products:(old.products||[])};
  }
  const EARNING_PERIODS=["today","yesterday","d7","month","m3","year","all"];
  // A filter → {from,to} and the same length just before it (to compare).
  function earningsPeriod(key,now=Date.now(),data={}){
    const today=earnDay(now), t0=earnMs(today), d=new Date(t0);
    const back=n=>earnDay(t0-n*EARN_DAY);
    let from=today, to=today;
    // One month («2026-11»), compared with the whole month before it; the current one is «month».
    if(/^\d{4}-\d{2}$/.test(key)&&key!==today.slice(0,7)){
      const [y,m]=key.split("-").map(Number), at=(...a)=>earnDay(new Date(...a).getTime());
      from=at(y,m-1,1); to=at(y,m,0);
      return {key,from,to,len:Math.round((earnMs(to)-earnMs(from))/EARN_DAY)+1,prevFrom:at(y,m-2,1),prevTo:at(y,m-1,0)};
    }
    if(/^\d{4}-\d{2}$/.test(key)) key="month";
    if(key==="yesterday"){ from=to=back(1); }
    else if(key==="d7") from=back(6);
    else if(key==="month") from=earnDay(new Date(d.getFullYear(),d.getMonth(),1).getTime());
    else if(key==="m3") from=back(89);
    else if(key==="year") from=`${d.getFullYear()}-01-01`;
    else if(key==="all") from=data.from||back(364);
    const len=Math.round((earnMs(to)-earnMs(from))/EARN_DAY)+1;
    return {key,from,to,len,prevFrom:earnDay(earnMs(from)-len*EARN_DAY),prevTo:earnDay(earnMs(from)-EARN_DAY)};
  }
  function earningsSum(data,from,to){
    let assoc=0,onsite=0,clicks=0,items=0,returned=0;
    for(const st of Object.values(data?.stores||{})) for(const [day,v] of Object.entries(st.days||{})){
      if(day<from||day>to) continue;
      if(st.onsite) onsite+=Number(v.e)||0; else assoc+=Number(v.e)||0;
      clicks+=Number(v.c)||0; items+=Number(v.i)||0; returned+=Number(v.r)||0;
    }
    return {assoc,onsite,clicks,items,returned};
  }
  // What the page shows for one filter. Creator Connections only counts for periods of a month or more
  // (whole months touching it), since Amazon gives it per month.
  const earningsPpcTotal=rows=>Math.round((rows||[]).reduce((a,r)=>a+(earnNum(r?.earningsAmount)||0),0)*100)/100;
  function earningsView(data,period){
    const r2=n=>Math.round(n*100)/100;
    const cur=earningsSum(data,period.from,period.to), prev=earningsSum(data,period.prevFrom,period.prevTo);
    const byDay=Object.keys(data?.cc||{}).some(k=>k.length===10);
    const ccFor=(f,t)=>Object.entries(data?.cc||{}).filter(([k])=>k.length===10?k>=f&&k<=t:k>=f.slice(0,7)&&k<=t.slice(0,7)).reduce((a,[,v])=>a+(Number(v)||0),0);
    const withCc=byDay||period.len>=28||period.key==="month";
    // No Asociados store read (Amazon only lets the store chosen in Informes be read): «—», not 0.
    const hasAssoc=Object.values(data?.stores||{}).some(st=>!st.onsite);
    const cc=withCc?ccFor(period.from,period.to):null, prevCc=withCc?ccFor(period.prevFrom,period.prevTo):0;
    const bountyDays=Object.values(data?.bounty||{}).flatMap(days=>Object.entries(days||{}));
    const bountyFor=(f,t)=>bountyDays.reduce((a,[k,v])=>k>=f&&k<=t?a+(Number(v)||0):a,0);
    const bounty=data?.bounty?bountyFor(period.from,period.to):null;
    const total=cur.assoc+cur.onsite+(cc||0)+(bounty||0), prevTotal=prev.assoc+prev.onsite+prevCc+bountyFor(period.prevFrom,period.prevTo);
    // Each bar carries where its money came from (owner 2026-12-11); null = Amazon has not said, not 0.
    const byMonth=period.len>62, series=new Map(), bar=()=>({assoc:hasAssoc?0:null,onsite:0,cc:byDay||byMonth?0:null,bounty:data?.bounty?0:null,clicks:0,items:0,returned:0});
    if(byMonth) for(const [m] of earningsMonths(period.from,period.to)) series.set(m,bar());
    else for(let t=earnMs(period.from);t<=earnMs(period.to);t+=EARN_DAY) series.set(earnDay(t),bar());
    for(const st of Object.values(data?.stores||{})) for(const [day,v] of Object.entries(st.days||{})){
      if(day<period.from||day>period.to) continue;
      const b=series.get(byMonth?day.slice(0,7):day); if(!b) continue;
      b[st.onsite?"onsite":"assoc"]+=Number(v.e)||0; b.clicks+=Number(v.c)||0; b.items+=Number(v.i)||0; b.returned+=Number(v.r)||0;
    }
    if(withCc) for(const [k,v] of Object.entries(data?.cc||{})){ if(k.length===10&&(k<period.from||k>period.to)) continue; const b=series.get(byMonth?k.slice(0,7):k); if(b&&b.cc!=null) b.cc+=Number(v)||0; }
    for(const [k,v] of bountyDays){ const b=k>=period.from&&k<=period.to&&series.get(byMonth?k.slice(0,7):k); if(b) b.bounty+=Number(v)||0; }
    return {assoc:hasAssoc?r2(cur.assoc):null,onsite:r2(cur.onsite),cc:cc==null?null:r2(cc),bounty:bounty==null?null:r2(bounty),
      // Already inside Creator Connections: shown apart, never added to the total.
      ppc:data?.ppc?.[`${period.from}..${period.to}`]??null,total:r2(total),prevTotal:r2(prevTotal),
      change:prevTotal>0?Math.round((total-prevTotal)/prevTotal*100):null,clicks:cur.clicks,items:cur.items,returned:cur.returned,
      byMonth,series:[...series].map(([label,b])=>({...b,label,value:r2(b.assoc+b.onsite+b.cc+b.bounty)}))};
  }
  // «Detalle por producto» (owner 2026-12-11): its four periods.
  const EARN_DETAIL_PERIODS=["month","lastMonth","year","lastYear"];
  function earningsDetailPeriod(key,now=Date.now()){
    const d=new Date(now), y=d.getFullYear(), m=d.getMonth(), at=(...a)=>earnDay(new Date(...a).getTime());
    return key==="lastMonth"?{key,from:at(y,m-1,1),to:at(y,m,0)}:key==="lastYear"?{key,from:at(y-1,0,1),to:at(y-1,11,31)}
      :key==="year"?{key,from:at(y,0,1),to:earnDay(now)}:{key:"month",from:at(y,m,1),to:earnDay(now)};
  }
  // What Amazon answered for one period → what each product and each campaign earned. tables: the overview report
  // of each store; cc: Creator Connections by product and by campaign; clicks: pay per click by product.
  // "-" (Amazon hides small sales) is null and marks the product as hidden: never counted as a real 0.
  function earningsDetail({tables=[],cc={},clicks=[]}={}){
    const r2=n=>Math.round(n*100)/100, val=v=>v==null||/^\s*-?\s*$/.test(String(v))?null:earnNum(v);
    const products=new Map(), at=(asin,title)=>{
      const k=String(asin||"").trim().toUpperCase(); if(!/^[A-Z0-9]{10}$/.test(k)) return null;
      if(!products.has(k)) products.set(k,{asin:k,title:"",assoc:0,onsite:0,cc:0,ppc:0,clicks:0,units:0,ccUnits:0,returned:0,hidden:false});
      const p=products.get(k); if(!p.title&&title) p.title=String(title).slice(0,160); return p;
    };
    for(const t of tables) for(const r of t.rows||[]){
      const p=at(r.asin,r.title); if(!p) continue;
      const e=val(r.earn), u=val(r.units);
      p[/^onamz/i.test(t.store)?"onsite":"assoc"]+=e||0; p.clicks+=val(r.clicks)||0; p.units+=u||0; p.returned+=val(r.returned)||0;
      if(e==null||u==null) p.hidden=true;
    }
    const named=new Map(), camps=new Map();
    for(const r of cc.products||[]){
      const p=at(r.asin,r.title); if(!p) continue;
      const e=val(r.earn); p.cc+=e||0; p.ccUnits+=val(r.units)||0; if(e==null) p.hidden=true;
      if(r.campaign){ const n=named.get(r.campaign)||{sum:0,asins:new Set()}; n.sum+=e||0; n.asins.add(p.asin); named.set(r.campaign,n); }
    }
    for(const r of cc.campaigns||[]){
      if(!r.campaign) continue;
      const c=camps.get(r.campaign)||{id:r.campaign,name:"",earned:0,clicks:0,units:0}, e=val(r.earn)||0;
      c.name=c.name||String(r.name||"").slice(0,160); c.earned+=e; c.clicks+=val(r.clicks)||0; c.units+=val(r.units)||0; camps.set(r.campaign,c);
    }
    // A campaign with only one product: all its money is that product's, even what Amazon hides on the product.
    for(const c of camps.values()){
      const n=named.get(c.id); if(!n||n.asins.size!==1) continue;
      const left=c.earned-n.sum; if(left>0.004) products.get([...n.asins][0]).cc+=left;
    }
    for(const r of clicks){ const p=at(r.asin,r.title); if(p) p.ppc+=val(r.earn)||0; }
    const list=[...products.values()].map(({ccUnits,...p})=>({...p,units:Math.max(p.units,ccUnits),assoc:r2(p.assoc),onsite:r2(p.onsite),cc:r2(p.cc),ppc:r2(p.ppc),total:r2(p.assoc+p.onsite+p.cc+p.ppc)}))
      .sort((a,b)=>b.total-a.total||b.units-a.units||b.clicks-a.clicks).slice(0,2000);
    return {products:list,campaigns:[...camps.values()].map(c=>({...c,earned:r2(c.earned)})).filter(c=>c.earned||c.units||c.clicks).sort((a,b)=>b.earned-a.earned).slice(0,500),
      total:r2([...products.values()].reduce((a,p)=>a+p.assoc+p.onsite+p.cc+p.ppc,0))};
  }
  const SALES_PANEL_ENABLED=false;
  function parseLinkedProductRow(cells,href){
    const m=String(href||"").match(/\/(?:gp\/product|dp)\/([A-Z0-9]{10})(?:[/?#]|$)/);
    if(!m||!Array.isArray(cells)||cells.length<3) return null;
    const title=String(cells[0]||"").trim().replace(/^\d+\s*/,"").replace(/\s+/g," ").slice(0,300);
    const clicks=Number(String(cells[1]||"").replace(/[^0-9]/g,""));
    return {asin:m[1],title,clicks:Number.isFinite(clicks)?clicks:0};
  }
  const SALES_LINKED_KEEP_MS=180*24*60*60*1000, SALES_LINKED_MAX=2000;
  const salesLinkedKey=userId=>`milaVi:user:${userId}:salesLinked`;
  // Keeps the linked products seen (180 days); the clicks are the highest seen for each product.
  function keepLinkedProducts(stored,rows,now=Date.now()){
    const out={};
    for(const s of Object.values(stored&&typeof stored==="object"?stored:{})) if(/^[A-Z0-9]{10}$/.test(String(s?.asin||""))&&now-(Number(s.seenAt)||0)<=SALES_LINKED_KEEP_MS) out[s.asin]=s;
    for(const r of rows||[]){
      if(!/^[A-Z0-9]{10}$/.test(String(r?.asin||""))) continue;
      const old=out[r.asin]||{};
      out[r.asin]={asin:r.asin,title:String(r.title||old.title||"").slice(0,300),clicks:Math.max(Number(r.clicks)||0,Number(old.clicks)||0),seenAt:now};
    }
    return Object.fromEntries(Object.entries(out).sort((a,b)=>(b[1].seenAt||0)-(a[1].seenAt||0)).slice(0,SALES_LINKED_MAX));
  }
  // Only the creator's own products can be the day's sale (owner's report 2026-11-22: «Probable»
  // showed products she never made a video of). Products merely viewed on Amazon used to count too.
  function ownSalesCatalog(catalog,ownAsins,clicksByAsin){
    const own=new Set(ownAsins||[]);
    return (catalog||[]).filter(p=>own.has(p.asin)).map(p=>({...p,clicks:Number(clicksByAsin?.[p.asin])||0}));
  }
  function pricesForDate(product,date){
    const end=Date.parse(`${date}T23:59:59Z`);
    const obs=(product?.history||[]).filter(o=>Number(o?.p)>0).sort((a,b)=>a.t-b.t);
    const before=obs.filter(o=>o.t<=end).pop()||obs[0];
    return [...new Set([before?.p,product?.price].map(Number).filter(p=>p>0).map(p=>Math.round(p*100)))];
  }
  function deduceDaySales(day,products,{maxItems=6,maxResults=5,maxSteps=200000}={}){
    const items=Number(day?.shipped);
    if(!(items>0)) return {status:"none",matches:[],total:0};
    if(day.revenue==null) return {status:"no_determinado",reason:tr("Amazon no muestra los ingresos de ese día."),matches:[],total:0};
    if(items>maxItems) return {status:"no_determinado",reason:tr("Demasiadas ventas ese día para deducirlas."),matches:[],total:0};
    const target=Math.round(day.revenue*100), earned=day.earnings==null?null:Math.round(day.earnings*100);
    const options=[];
    for(const product of products||[]) for(const cents of pricesForDate(product,day.date)) if(cents<=target+2) options.push({product,cents});
    const found=new Map(); let steps=0;
    const walk=(start,left,sum,picked)=>{
      if(++steps>maxSteps) return;
      if(left===0){
        if(Math.abs(sum-target)>2) return;
        const id=picked.map(o=>o.product.asin).sort().join("+");
        if(!found.has(id)) found.set(id,picked.slice());
        return;
      }
      for(let i=start;i<options.length;i++){
        if(sum+options[i].cents>target+2) continue;
        picked.push(options[i]); walk(i,left-1,sum+options[i].cents,picked); picked.pop();
      }
    };
    walk(0,items,0,[]);
    const judged=[];
    for(const picked of found.values()){
      const known=picked.every(o=>o.product.range);
      let fit=null;
      if(known&&earned!=null){
        const min=picked.reduce((a,o)=>a+o.cents*o.product.range.min/100,0), max=picked.reduce((a,o)=>a+o.cents*o.product.range.max/100,0), slack=picked.length+1;
        fit=earned>=min-slack&&earned<=max+slack;
      }
      if(fit===false) continue;
      judged.push({fit,products:picked.map(o=>({asin:o.product.asin,title:o.product.title,price:o.cents/100,clicks:Number(o.product.clicks)||0}))});
    }
    // A combination that fits the commission first; then the one whose products got more clicks.
    const clicksOf=j=>j.products.reduce((a,x)=>a+(Number(x.clicks)||0),0);
    judged.sort((a,b)=>(b.fit===true)-(a.fit===true)||clicksOf(b)-clicksOf(a));
    const status=!judged.length?"no_determinado":judged.length===1&&judged[0].fit===true?"seguro":"probable";
    return {status,matches:judged.slice(0,maxResults),total:judged.length,reason:judged.length?"":tr("Ningún producto conocido encaja con esos totales."),incomplete:steps>maxSteps};
  }

  // Collaborations from the Messages chat: same brand despite capitals or spaces.
  // «Pendiente de disponibilidad» (the brand has no samples now) and «Contactar más adelante»
  // (write to the brand later) added on the owner's request 2026-11-29.
  const COLLAB_STAGES=["POR RESPONDER","PENDIENTE","PENDIENTE DE DISPONIBILIDAD","CONTACTAR MÁS ADELANTE","PRODUCTO POR RECIBIR","PRODUCTO RECIBIDO","CONTENIDO EN PROCESO","CONTENIDO ENTREGADO","COLABORACIÓN FINALIZADA"];
  function findCollaborationKey(collaborations,brand){
    const wanted=normalizeBrand(brand);
    return wanted?Object.keys(collaborations||{}).find(name=>normalizeBrand(name)===wanted)||null:null;
  }

  function chunk(list, size){
    const out=[];
    for(let i=0;i<(list||[]).length;i+=size) out.push(list.slice(i,i+size));
    return out;
  }

  // ⑤ Tareas (25.42.0, owner's choices 2026-11-10): what needs doing, from data the
  // extension already keeps in this browser (no Amazon requests). Left out on purpose by
  // the owner: brands waiting for a reply (many need none), Free Samples without proof
  // and sales (not exact). Accepted campaigns "without video" need the video list; with
  // none saved yet they are not judged.
  // ⭐ Campaigns the creator follows (25.43.0, owner's request 2026-11-11), to accept
  // them before the spots or the time run out. Colour by what is left, counting spots
  // and share together (20 left of 30 is not 20 left of 1,000): red with 20 spots or
  // fewer, under 10 % left, 3 days or less, or 10 % budget or less; yellow with 50 or
  // fewer or under 25 % left; green otherwise; "gone" once it can't be accepted.
  function watchLevel(row,now=Date.now()){
    const s=radarStatus(row||{},now);
    if(s.level==="closed") return {...s,watch:"gone"};
    const share=s.required&&s.remaining!=null?s.remaining/s.required:null;
    const red=(s.remaining!=null&&(s.remaining<=20||share<0.10))||(s.daysLeft!=null&&s.daysLeft<=3)||(s.budgetPct!=null&&s.budgetPct<=0.10);
    const yellow=s.remaining!=null&&(s.remaining<=50||share<0.25);
    return {...s,watch:red?"red":yellow?"yellow":"green"};
  }
  // What is kept of a followed campaign: page data, so only checked fields survive.
  function watchedCampaign(c,now=Date.now()){
    const id=String(c?.campaignId||"").trim();
    if(!/^[A-Za-z0-9._:-]{1,80}$/.test(id)) return null;
    const num=v=>{ const n=Number(v); return v==null||v===""||!Number.isFinite(n)?null:n; };
    const r=c.row||{};
    const asin=String(c.asin||"").toUpperCase();
    return {
      campaignId:id, adId:String(c.adId||"").slice(0,80), name:String(c.name||r.name||"").slice(0,200), brand:String(c.brand||r.brand||"").slice(0,100),
      asin:/^[A-Z0-9]{10}$/.test(asin)?asin:"", url:isCreatorConnectionsUrl(c.url)?String(c.url).slice(0,500):"",
      row:{campaignId:id,accepted:num(r.accepted),required:num(r.required),fullyClaimed:r.fullyClaimed==null?null:!!r.fullyClaimed,
        end:num(r.end),budgetLeft:num(r.budgetLeft),budgetTotal:num(r.budgetTotal)},
      addedAt:num(c.addedAt)||now, checkedAt:num(c.checkedAt)||now, gone:!!c.gone
    };
  }
  const WATCH_ORDER={red:0,yellow:1,green:2,gone:3};

  const TASK_DONE_STAGES=["CONTENIDO ENTREGADO","COLABORACIÓN FINALIZADA"];
  function buildTasks({collaborations={},videos=null,joinedAds=null,openByAsin={},watched=[],now=Date.now()}={}){
    const DAY=86400000;
    const videoAsins=new Set((videos||[]).flatMap(v=>v?.asins||[]));
    // Accepted campaigns with no content sent yet, per Amazon (owner's request 2026-11-12;
    // replaces the guess "closing in 3 days, product in no video"). The nearest end first.
    const noContent=(joinedAds||[])
      .filter(ad=>ad?.contentCount===0&&(!ad.end||ad.end>now))
      .map(ad=>({...ad,daysLeft:ad.end?Math.max(1,Math.ceil((ad.end-now)/DAY)):null}))
      .sort((a,b)=>(a.end||Infinity)-(b.end||Infinity));
    const joinedIds=new Set((joinedAds||[]).map(ad=>String(ad.campaignId)));
    const availableProducts=[...videoAsins].filter(a=>(openByAsin[a]||[]).some(c=>!joinedIds.has(String(c?.campaignId))&&(!c?.end||c.end>now))).length;
    const pending=Object.entries(collaborations||{})
      .filter(([,c])=>!TASK_DONE_STAGES.includes(c?.stage||"PENDIENTE"))
      .map(([brand,c])=>{ const at=Date.parse(c?.updatedAt||c?.createdAt||""); return {brand,stage:c?.stage||"PENDIENTE",days:Number.isFinite(at)?Math.max(0,Math.floor((now-at)/DAY)):null}; })
      .sort((a,b)=>(b.days??-1)-(a.days??-1)||a.brand.localeCompare(b.brand));
    const followed=(watched||[]).filter(c=>c?.campaignId&&!joinedIds.has(String(c.campaignId)))
      .map(c=>{ const s=watchLevel(c.row,now); return {...c,...s,watch:c.gone?"gone":s.watch}; })
      .sort((a,b)=>WATCH_ORDER[a.watch]-WATCH_ORDER[b.watch]||(a.end||Infinity)-(b.end||Infinity));
    return {noContent,availableProducts,campaignsChecked:!!videos&&Object.keys(openByAsin||{}).length>0,collaborations:pending,watched:followed,
      count:noContent.length+pending.length+followed.filter(c=>c.watch==="red"||c.watch==="yellow").length};
  }

  // Pendientes as plain text to send to the phone (beta testers' request, 2026-11-16): only
  // the sections the creator ticked. Nothing leaves the browser unless she copies or shares it.
  const TASK_SHARE_SECTIONS=["watched","noContent","videos","collaborations"];
  function tasksShareText(tasks,sections=TASK_SHARE_SECTIONS,{stageLabel=s=>tr(s),now=Date.now()}={}){
    const on=new Set(sections), n=(k,one,many)=>tr(k===1?one:many,{n:k}), out=[];
    const days=d=>d==null?"":n(d,"cierra en {n} día","cierra en {n} días");
    const add=(title,lines)=>{ if(lines.length) out.push(`${title} (${lines.length})\n${lines.map(l=>`• ${l}`).join("\n")}`); };
    if(on.has("watched")) add(tr("⭐ Campañas que sigues"),(tasks?.watched||[]).filter(c=>c.watch!=="gone").map(c=>[c.brand||tr("Marca"),c.name,c.remaining!=null?n(c.remaining,"queda {n} cupo","quedan {n} cupos"):"",days(c.daysLeft)].filter(Boolean).join(" · ")));
    if(on.has("noContent")) add(tr("📤 Campañas sin contenido"),(tasks?.noContent||[]).map(c=>[c.brand||tr("Marca"),c.name,days(c.daysLeft)].filter(Boolean).join(" · ")));
    if(on.has("videos")&&tasks?.availableProducts) out.push(`${tr("🎬 Campañas para tus videos")}\n• ${n(tasks.availableProducts,"Hay campañas disponibles en {n} producto de tus videos","Hay campañas disponibles en {n} productos de tus videos")}`);
    if(on.has("collaborations")) add(tr("📦 Colaboraciones sin terminar"),(tasks?.collaborations||[]).map(c=>[c.brand,stageLabel(c.stage),c.days==null?"":c.days===0?tr("actualizada hoy"):n(c.days,"sin cambios hace {n} día","sin cambios hace {n} días")].filter(Boolean).join(" · ")));
    const head=tr("📋 Mis pendientes en Mila.Desk · {date}",{date:new Date(now).toLocaleDateString(root.MilaI18n?.locale?.()||"es-DO")});
    return out.length?`${head}\n\n${out.join("\n\n")}`:`${head}\n\n${tr("No tengo pendientes en lo que elegí.")}`;
  }

  // 🛍️ Lo que ya compré (beta testers' request, 2026-11-16). The orders page is read in a
  // tab Mila.Desk opens for it (Amazon sends the orders encrypted and the page decrypts them,
  // so they cannot be fetched). Only ASIN, title, image and order date are kept, in memory.
  const ORDER_FILTERS=["last30","months-3","year-2026","year-2025","year-2024","year-2023"]; // "all" is read year by year in the service worker
  function ordersPageUrl(filter,page=1){
    const f=ORDER_FILTERS.includes(filter)||/^year-20\d\d$/.test(filter)?filter:"months-3";
    return `https://www.amazon.com/your-orders/orders?timeFilter=${f}${page>1?`&page=${Math.floor(page)}`:""}`;
  }
  // One row per product: the most recent order first, with how many times it was bought.
  function mergeOrderItems(items){
    const byAsin=new Map();
    for(const it of items||[]){
      const asin=String(it?.asin||"").toUpperCase();
      if(!/^[A-Z0-9]{10}$/.test(asin)) continue;
      const prev=byAsin.get(asin);
      if(prev){ prev.times++; if(!prev.title&&it.title) prev.title=it.title; if(!prev.image&&it.image) prev.image=it.image; continue; }
      byAsin.set(asin,{asin,title:String(it.title||"").slice(0,300),image:String(it.image||""),orderDate:String(it.orderDate||"").slice(0,40),times:1});
    }
    return [...byAsin.values()];
  }

  // 🏪 Revisión de la tienda (beta testers' request, 2026-11-16): facts only. Whether a
  // product page says it is not sold now. Amazon's page text, in English or Spanish; a page
  // that does not say so counts as sold (no guess).
  function productAvailabilityFromHtml(html){
    const s=String(html||"");
    const block=(s.match(/id="availability"[\s\S]{0,1500}?<\/div>/)||[""])[0]+(s.match(/id="outOfStock"[\s\S]{0,1500}?<\/div>/)||[""])[0];
    const unavailable=/Currently unavailable|We don't know when or if this item will be back|No disponible por el momento|No sabemos cuándo/i.test(block);
    const title=((s.match(/id="productTitle"[^>]*>\s*([^<]+)/)||[])[1]||"").trim().slice(0,300);
    // Main picture id: the edit page shows no ASIN, only this picture (owner, 2026-12-06).
    const image=((s.match(/id="landingImage"[^>]*>/)||[""])[0].match(/\/images\/I\/([A-Za-z0-9+_-]{6,40})\./)||[])[1]||"";
    return {unavailable,title,image};
  }
  // 🗑️ «Quitar ese producto del video»: which tagged rows of Creator Hub's edit page are the products to
  // remove. rows: [{image, text}]; wanted: every product of the video [{i: picture id, t: title, gone}].
  // The page shows no ASIN and Amazon's names may come in another language, so each row is paired with
  // the product it looks most like (same picture first, then shared words, best pairs first); a row left
  // with a single product left is paired by elimination. Rows paired with a gone product are returned.
  function rowsToRemove(rows=[],wanted=[]){
    rows=rows||[]; wanted=(wanted||[]).slice(0,20);
    const words=rows.map(r=>productWords(r.text));
    const pairs=[];
    rows.forEach((r,ri)=>wanted.forEach((w,wi)=>{
      if(w.i&&r.image===w.i){ pairs.push([1e3,ri,wi]); return; }
      const want=productWords(w.t); let n=0; for(const x of want) if(words[ri].has(x)) n++;
      if(n) pairs.push([n/Math.max(1,want.size)+n/1e3,ri,wi]);
    }));
    pairs.sort((a,b)=>b[0]-a[0]);
    const rowOf=new Map(), usedRow=new Set();
    for(const [,ri,wi] of pairs) if(!usedRow.has(ri)&&!rowOf.has(wi)){ usedRow.add(ri); rowOf.set(wi,ri); }
    const freeRows=rows.map((_,ri)=>ri).filter(ri=>!usedRow.has(ri)), freeWanted=wanted.map((_,wi)=>wi).filter(wi=>!rowOf.has(wi));
    if(freeRows.length===1&&freeWanted.length===1) rowOf.set(freeWanted[0],freeRows[0]);
    // A gone product is only marked when the page lists exactly the video's products (no guessing).
    if(rows.length!==wanted.length) return wanted.some(w=>w.gone&&w.i)?rows.map((r,ri)=>ri).filter(ri=>wanted.some(w=>w.gone&&w.i&&rows[ri].image===w.i)):[];
    return [...new Set(wanted.map((w,wi)=>w.gone?rowOf.get(wi):undefined).filter(x=>x!==undefined))];
  }
  // ✍️ Títulos con IA (owner's request 2026-11-27): the «About this item» points of a product
  // page (public), so the AI writes titles with the product's real details. At most 5 × 200.
  function productBulletsFromHtml(html){
    const s=String(html||""), at=s.indexOf('id="feature-bullets"');
    if(at<0) return [];
    const text=v=>v.replace(/<[^>]*>/g," ").replace(/&amp;/g,"&").replace(/&quot;/g,'"').replace(/&#39;|&apos;/g,"'").replace(/&nbsp;/g," ").replace(/&[a-z#0-9]+;/gi," ").replace(/\s+/g," ").trim();
    return [...s.slice(at,at+20000).matchAll(/<span class="a-list-item">([\s\S]*?)<\/span>/g)].map(m=>text(m[1])).filter(t=>t.length>=10).slice(0,5).map(t=>t.slice(0,200));
  }
  // The ASIN of the search result that shows this picture id (Creator Hub's tag window shows
  // the product's picture and name, not its ASIN). '' when no result has that exact picture.
  function asinByImageFromSearchHtml(html,imageId){
    if(!/^[A-Za-z0-9+_-]{6,40}$/.test(String(imageId||""))) return "";
    for(const part of String(html||"").split('data-asin="').slice(1)){
      const asin=part.slice(0,10);
      if(/^[A-Z0-9]{10}"/.test(part.slice(0,11))&&part.includes("/images/I/"+imageId+".")) return asin;
    }
    return "";
  }
  // 🩺 «Buscar el producto nuevo» (owner's request 2026-12-06): a brand sometimes lists the same product
  // again under a new ASIN (her lock). The brand from the product page byline, the results of an
  // Amazon search, and the ones most like the old product (same brand, same words).
  function productBrandFromHtml(html){
    const raw=(String(html||"").match(/id="bylineInfo"[^>]*>([^<]{1,200})</)||[])[1]||"";
    return raw.replace(/&amp;/g,"&").replace(/^\s*(Visit the|Visita la tienda de|Brand:|Marca:)\s*/i,"").replace(/\s*(Store|Tienda)\s*$/i,"").trim().slice(0,80);
  }
  function searchResultsFromHtml(html){
    const s=String(html||""), out=[], seen=new Set();
    const text=v=>v.replace(/<[^>]*>/g," ").replace(/&amp;/g,"&").replace(/&quot;/g,'"').replace(/&#39;|&apos;/g,"'").replace(/&[a-z#0-9]+;/gi," ").replace(/\s+/g," ").trim();
    for(const part of s.split('data-asin="').slice(1)){
      const asin=part.slice(0,10);
      if(!/^[A-Z0-9]{10}"/.test(part.slice(0,11))||seen.has(asin)) continue;
      const head=part.slice(0,600);
      if(!/data-component-type="s-search-result"/.test(head)) continue;
      const body=part.slice(0,30000).split('data-asin="')[0];
      const h2=(body.match(/<h2[^>]*>([\s\S]*?)<\/h2>/)||[])[1]||"";
      const title=(text(h2)||text((body.match(/<h2[^>]*aria-label="([^"]+)"/)||[])[1]||"")).slice(0,300);
      const image=(body.match(/<img[^>]*class="s-image"[^>]*src="([^"]+)"/)||body.match(/<img[^>]*src="([^"]+)"[^>]*class="s-image"/)||[])[1]||"";
      if(!title) continue;
      seen.add(asin); out.push({asin,title,image});
      if(out.length>=20) break;
    }
    return out;
  }
  const productWords=t=>new Set(String(t||"").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"").split(/[^a-z0-9]+/).filter(w=>w.length>=3));
  function likelyReplacements({name="",brand="",oldAsins=[],results=[]}={}){
    // Same brand always (owner, 2026-12-06: no Apple for a Samsung); unknown brand → the name's first word, which on Amazon is the brand.
    const want=productWords(name), b=(String(brand||"").trim()||String(name).trim().split(/\s+/)[0]||"").toLowerCase(), old=new Set(oldAsins);
    if(!want.size) return [];
    return (results||[]).filter(r=>r&&!old.has(r.asin)).map(r=>{
      const got=productWords(r.title); let same=0; for(const w of want) if(got.has(w)) same++;
      // Both ways (owner, 2026-12-07: «solo productos 100 % similares»): almost every word of hers is in
      // the result, and the result is not another thing that only mentions it («Case for …»).
      const score=same/want.size, back=got.size?same/got.size:0, sameBrand=!!b&&String(r.title).toLowerCase().includes(b);
      return {...r,score:Math.round(Math.min(score,back+0.25)*100),sameBrand,back};
    }).filter(r=>r.sameBrand&&r.score>=85&&r.back>=0.6).map(({back,...r})=>r).sort((x,y)=>(y.sameBrand-x.sameBrand)||(y.score-x.score)).slice(0,3);
  }
  // 💊 Recuperación (owner's request 2026-12-06): where a video stands after her title or cover change.
  // testing: its 7 days (or still too few looks) · healed: shows better now · failed: did not help.
  // A month after the verdict it goes back to the plain list.
  // A week after the test week ends: 14 days after Amazon approved the change.
  function hospitalLeavesAt(change){ return Number(change?.until)+7*864e5; }
  function hospitalRecovery(change,color,now=Date.now()){
    if(!change||typeof change!=="object") return null;
    if(change.phase==="testing"||change.verdict==="unknown") return "testing";
    // Owner, 2026-12-16: a healthy one leaves by itself (hospitalLeavesAt) and goes on in «Sanos»; one that
    // did not improve stays until she changes it again or leaves it as it is.
    const healed=change.verdict==="better"&&color!=="red"&&color!=="orange";
    if((healed||color==="green")&&Number(change.until)&&now>hospitalLeavesAt(change)) return null;
    return healed?"healed":"failed";
  }
  // 🩺 Revisor de variantes (owner's request 2026-11-22). Since 14 Apr 2026 Amazon pays the
  // onsite commission only for the same ASIN variant (or one in the same category) as the
  // product page the video is on (Associates agreement, «What's changed»).
  // The other ASINs of a product family, from the product page (dimensionToAsinMap).
  function siblingsFromHtml(html,asin){
    const map=(String(html||"").match(/"dimensionToAsinMap"\s*:\s*\{[^}]*\}/)||[""])[0];
    return [...new Set(map.match(/\b[A-Z0-9]{10}\b/g)||[])].filter(a=>a!==asin).slice(0,60);
  }
  // 🎨 The name of each variant (color, size, model) from the product page's
  // dimensionValuesDisplayData: {"B0…":["Black","Large"]} → {"B0…":"Black · Large"} (owner, 2026-12-03).
  function variantNamesFromHtml(html){
    const m=String(html||"").match(/"dimensionValuesDisplayData"\s*:\s*(\{[^{}]*\})/); if(!m) return {};
    let raw; try{ raw=JSON.parse(m[1]); }catch{ return {}; }
    const out={};
    for(const [asin,v] of Object.entries(raw||{})){
      if(!/^[A-Z0-9]{10}$/.test(asin)) continue;
      const name=(Array.isArray(v)?v:[v]).filter(x=>typeof x==="string"&&x.trim()).map(x=>x.trim()).join(" · ").slice(0,80);
      if(name) out[asin]=name;
      if(Object.keys(out).length>=60) break;
    }
    return out;
  }
  // 🎨 Only the variants that change the COLOR and nothing else (owner, 2026-12-03: a 4" and a 5.5"
  // speaker, or a round and a square lock, are different products). Amazon's twister data:
  // "dimensions":["color_name","size_name"], "dimensionToAsinMap":{"0_0":"B0…","1_0":"B0…"}
  // (read on a real page 2026-12-03). No color dimension → no color variants.
  function colorSiblingsFromHtml(html,asin){
    const text=String(html||"");
    let dims=[], map={};
    try{ dims=JSON.parse((text.match(/"dimensions"\s*:\s*(\[[^\]]*\])/)||[])[1]||"[]"); }catch{ dims=[]; }
    try{ map=JSON.parse((text.match(/"dimensionToAsinMap"\s*:\s*(\{[^{}]*\})/)||[])[1]||"{}"); }catch{ map={}; }
    const color=(Array.isArray(dims)?dims:[]).findIndex(d=>/^colou?r(_name)?$/i.test(String(d)));
    if(color<0) return [];
    const mine=Object.keys(map).find(k=>map[k]===asin); if(mine==null) return [];
    const parts=k=>String(k).split("_"), me=parts(mine);
    return [...new Set(Object.entries(map).filter(([k,a])=>a!==asin&&/^[A-Z0-9]{10}$/.test(String(a))&&parts(k).length===me.length&&parts(k).every((p,i)=>i===color||p===me[i])).map(([,a])=>a))].slice(0,30);
  }
  // Open campaigns shared between creators (owner, 2026-12-03: «a todos nos salen las mismas campañas»):
  // public campaign facts only, never a personal invitation (PENDING_CREATOR_ACTION), at most 10 (the shared row is limited to 16 KB).
  function sharedCampaignList(list){
    const str=(v,n)=>typeof v==="string"?v.slice(0,n):"";
    const num=v=>Number.isFinite(Number(v))?Number(v):null;
    return (Array.isArray(list)?list:[]).filter(c=>c&&/^[A-Za-z0-9._:-]{1,80}$/.test(String(c.campaignId||""))&&String(c.status||"").toUpperCase()!=="PENDING_CREATOR_ACTION")
      .slice().sort((a,b)=>(num(b.ratePercent)||0)-(num(a.ratePercent)||0)).slice(0,10)
      .map(c=>({campaignId:String(c.campaignId),brand:str(c.brand,100),name:str(c.name,150),ratePercent:num(c.ratePercent)||0,status:str(c.status,40),
        start:num(c.start),end:num(c.end),accepted:num(c.accepted)||0,required:num(c.required)||0,fullyClaimed:!!c.fullyClaimed,providingSample:!!c.providingSample,
        asins:(Array.isArray(c.asins)?c.asins:[]).filter(a=>/^[A-Z0-9]{10}$/.test(String(a))).slice(0,10)}));
  }
  // Search rows (by ASIN) of campaigns that do not include that ASIN: kept small for the cache.
  const variantSearchRows=(rows,asin)=>(rows||[]).filter(c=>c?.campaignId&&!asinList(c.campaignAsins).includes(asin)).slice(0,30);
  // Open campaigns for another variant of the same product (a sibling ASIN), with that ASIN.
  function otherVariantOpen(rows,asin,siblings=[],joinedIds=new Set()){
    const family=new Set(siblings||[]), out=[];
    for(const c of rows||[]){
      const asins=asinList(c?.campaignAsins);
      if(asins.includes(asin)) continue;
      const hit=asins.find(a=>family.has(a)); if(!hit) continue;
      for(const o of toOpenOpportunities([c],hit,joinedIds)) out.push({...o,variantAsin:hit});
    }
    return out;
  }
  // What the Hospital adds for one video from the product checks (the former «Revisión de la
  // tienda»): products no longer sold, open campaigns not accepted, and campaigns that are for
  // another variant than the one tagged. Facts only; the texts are Spanish keys.
  function hospitalStoreItems({video={},products={},openByAsin={},othersByAsin={},siblingsByAsin={},namesByAsin={},colorsByAsin={},joined=[],joinedIds=new Set(),now=Date.now()}={}){
    const items=[], asins=video.asins||[], tagged=new Set(asins);
    const who=a=>asins.length>1?a+": ":"";
    const add=(area,level,text,asin)=>items.push(asin?{area,level,text,asin}:{area,level,text});
    const pct=n=>Number(n||0).toFixed(1);
    for(const a of asins){
      const p=products[a];
      if(p?.gone) add("Producto","grave",tr("{who}La página del producto ya no existe: este video ya no puede salir ahí.",{who:who(a)}),a);
      else if(p?.unavailable) add("Producto","leve",tr("{who}Amazon dice que no está disponible por el momento.",{who:who(a)}),a);
      for(const c of (openByAsin[a]||[]).filter(c=>!joinedIds.has(String(c.campaignId))&&(!c.end||c.end>now)))
        add("Campañas","nota",tr("{who}Campaña abierta sin aceptar: {brand} +{pct} %.",{who:who(a),brand:c.brand||tr("Marca"),pct:pct(c.ratePercent)}));
      const family=new Set(siblingsByAsin[a]||[]);
      // An accepted campaign that covers a sibling but none of the tagged ASINs.
      for(const ad of joined||[]){
        const list=Array.isArray(ad?.asins)?ad.asins:[];
        if(list.some(x=>tagged.has(x))||(ad.end&&ad.end<now)) continue;
        const other=list.find(x=>family.has(x)); if(!other) continue;
        add("Variantes","grave",tr("{who}Tu campaña aceptada de {brand} es de otra variante ({other}), no de la que etiquetaste. Amazon paga la comisión on-site solo por la misma variante: etiqueta también {other} en este video.",{who:who(a),brand:ad.brand||tr("Marca"),other}));
      }
      // 🎨 Colors or models of the same product the video is not on (owner, 2026-12-03): the video
      // only shows on the pages of the ASINs it has, so each missing variant is a page without it.
      const names=namesByAsin[a]||{}, colors=colorsByAsin[a];
      if(Array.isArray(colors)){
        const missing=colors.filter(x=>!tagged.has(x));
        if(missing.length){
          const label=x=>names[x]?`${names[x]} (${x})`:x;
          const list=missing.slice(0,8).map(label).join(", ")+(missing.length>8?" "+tr("y {n} más",{n:missing.length-8}):"");
          add("Variantes","leve",tr(missing.length===1?"{who}Este producto tiene otra variante (color o modelo) y tu video solo sale en {mine}. Agrégala al video para salir también en su página: {list}.":"{who}Este producto tiene {n} variantes más (colores o modelos) y tu video solo sale en {mine}. Agrégalas al video para salir también en sus páginas: {list}.",{who:who(a),n:missing.length,mine:names[a]||a,list}));
        }
      }
      for(const c of othersByAsin[a]||[]){
        if(tagged.has(c.variantAsin)||(c.end&&c.end<now)) continue;
        add("Variantes","leve",tr("{who}Hay una campaña de {brand} (+{pct} %) para otra variante ({other}): si etiquetas esa variante en el video, puedes aceptarla.",{who:who(a),brand:c.brand||tr("Marca"),pct:pct(c.ratePercent),other:c.variantAsin}));
      }
    }
    const seen=new Set();
    return items.filter(i=>!seen.has(i.text)&&seen.add(i.text));
  }
  // Which list each video goes in. Each video can be in several.
  function storeReviewGroups(video,products={},openByAsin={},joinedIds=new Set(),now=Date.now()){
    const out=[], asins=video?.asins||[];
    const state=String(video?.state||"").toUpperCase();
    if(state&&state!=="LIVE") out.push("rejected");
    if(!asins.length) out.push("untagged");
    if(asins.some(a=>products[a]&&(products[a].gone||products[a].unavailable))) out.push("discontinued");
    if(asins.some(a=>(openByAsin[a]||[]).some(c=>!joinedIds.has(String(c.campaignId))&&(!c.end||c.end>now)))) out.push("campaign");
    return out;
  }

  // 🪪 Media kit (owner's authorization 2026-11-17). What the creator writes is cut to known
  // fields and sizes before it is saved; the public page draws it again with textContent.
  const MEDIA_KIT_NETWORKS=Object.freeze({
    instagram:/^https:\/\/(www\.)?instagram\.com\//i, tiktok:/^https:\/\/(www\.)?tiktok\.com\//i,
    youtube:/^https:\/\/(www\.|m\.)?(youtube\.com|youtu\.be)\//i, pinterest:/^https:\/\/([a-z]{2,3}\.|www\.)?pinterest\.[a-z.]{2,6}\//i,
    facebook:/^https:\/\/(www\.|m\.)?facebook\.com\//i, storefront:/^https:\/\/www\.amazon\.com\/shop\//i
  });
  const MEDIA_KIT_MAX_VIDEOS=8;
  // The profile photo of the creator's storefront (amazon.com/shop/<handle>), seen 2026-11-17.
  function storefrontPhotoFromHtml(html){
    const tag=(String(html||"").match(/<img[^>]*id="shop-influencer-profile-header-image"[^>]*>/)||String(html||"").match(/<img[^>]*alt="Influencer's Profile Image"[^>]*>/)||[""])[0];
    const src=(tag.match(/src="([^"]+)"/)||[])[1]||"";
    return /^https:\/\/m\.media-amazon\.com\/images\/[\w%./+,-]{1,300}$/.test(src)?src:"";
  }
  function mediaKitSlug(text){
    return String(text||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"").slice(0,30).replace(/-+$/,"");
  }
  const isMediaKitSlug=s=>/^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$/.test(String(s||""));
  // The metrics proof the creator uploaded (the file is in Storage; this is only its label).
  const MEDIA_KIT_PROOF_TYPES=["application/pdf","image/png","image/jpeg","image/webp"];
  const MEDIA_KIT_PROOF_MAX=5*1024*1024;
  function mediaKitProof(p){
    if(!p||typeof p!=="object"||!MEDIA_KIT_PROOF_TYPES.includes(p.type)) return null;
    const at=Math.floor(Number(p.at));
    return {type:p.type,name:String(p.name??"").replace(/[\u0000-\u001f\u007f]/g," ").trim().slice(0,120),at:Number.isFinite(at)&&at>0?at:null};
  }
  // The real type of an uploaded file from its first bytes (never from its name or what the
  // browser claims): PDF, PNG, JPEG or WebP; anything else is refused.
  function mediaKitProofType(bytes){
    const b=bytes||[], at=(i,list)=>list.every((v,j)=>b[i+j]===v);
    if(at(0,[0x25,0x50,0x44,0x46,0x2d])) return "application/pdf";
    if(at(0,[0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a])) return "image/png";
    if(at(0,[0xff,0xd8,0xff])) return "image/jpeg";
    if(at(0,[0x52,0x49,0x46,0x46])&&at(8,[0x57,0x45,0x42,0x50])) return "image/webp";
    return "";
  }
  function cleanMediaKit(input){
    const d=input&&typeof input==="object"?input:{};
    const txt=(v,max)=>String(v??"").replace(/[\u0000-\u001f\u007f]/g," ").replace(/\s+/g," ").trim().slice(0,max);
    const num=v=>{ const n=Math.floor(Number(v)); return Number.isFinite(n)&&n>=0&&n<1e10?n:null; };
    const links={}, followers={};
    for(const [k,re] of Object.entries(MEDIA_KIT_NETWORKS)){
      const url=txt(d.links?.[k],200);
      if(url&&re.test(url)) links[k]=url;
      const f=num(d.followers?.[k]); if(f!=null&&k!=="storefront") followers[k]=f;
    }
    const isEmail=v=>/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)?v:"", phoneTxt=v=>txt(v,24).replace(/[^\d+ ]/g,"");
    const email=txt(d.contact?.email,120), whatsapp=phoneTxt(d.contact?.whatsapp), phone=phoneTxt(d.contact?.phone);
    const st=d.stats&&typeof d.stats==="object"?d.stats:null;
    const stats=st?{at:num(st.at),videos:num(st.videos),views:num(st.views),pctViewed:st.pctViewed==null?null:Math.max(0,Math.min(100,Math.round(Number(st.pctViewed)||0))),campaigns:num(st.campaigns),collabsDone:num(st.collabsDone)}:null;
    const amazonImage=u=>/^https:\/\/m\.media-amazon\.com\/images\/[\w%./+,-]{1,300}$/.test(String(u||""))?String(u):"";
    const top=(Array.isArray(d.top)?d.top:[]).slice(0,MEDIA_KIT_MAX_VIDEOS).map(v=>({title:txt(v?.title,140),views:num(v?.views),
      thumb:amazonImage(v?.thumb),
      url:/^https:\/\/www\.amazon\.com\/shop\/[\w.-]+\/video\/[\w.-]+/i.test(String(v?.url||""))?String(v.url).slice(0,300):""})).filter(v=>v.url||v.title);
    const show=d.show&&typeof d.show==="object"?d.show:{};
    // Contact: each one shown or not (25.52: was one "show my contact" for all, kept as default).
    const contactOn=k=>show[k]!=null?show[k]!==false:show.contact!==false;
    // Shipping address (owner, 2026-11-17): kept only while she accepted showing it (the
    // public warning), so a hidden address is never stored with the public kit.
    const a=d.address&&typeof d.address==="object"?d.address:{};
    const address=show.address===true?{name:txt(a.name,80),line1:txt(a.line1,100),line2:txt(a.line2,100),city:txt(a.city,60),state:txt(a.state,40),zip:txt(a.zip,12),
      phone:phoneTxt(a.phone),email:isEmail(txt(a.email,120))}:null;
    const addressOn=!!(address&&address.line1);
    return {name:txt(d.name,80),photo:amazonImage(d.photo),tagline:txt(d.tagline,600),topics:(Array.isArray(d.topics)?d.topics:String(d.topics||"").split(",")).map(t=>txt(t,30)).filter(Boolean).slice(0,8),
      links,followers,contact:{email:isEmail(email),whatsapp,phone},rates:txt(d.rates,600),
      address:addressOn?address:null,addressAcceptedAt:addressOn?num(d.addressAcceptedAt):null,
      lang:d.lang==="en"?"en":"es",stats,top,proof:mediaKitProof(d.proof),
      theme:{accent:/^#[0-9a-f]{6}$/i.test(String(d.theme?.accent||""))?String(d.theme.accent).toLowerCase():"#ff6a1a",bg:d.theme?.bg==="light"?"light":"dark"},
      show:{stats:show.stats!==false,videos:show.videos!==false,email:contactOn("email"),whatsapp:contactOn("whatsapp"),phone:contactOn("phone"),
        rates:show.rates===true,followers:show.followers!==false,proof:show.proof===true,address:addressOn}};
  }
  // The numbers Mila.Desk reads from Amazon for the kit: published videos, their views and
  // average % watched (weighted by views), the most watched, campaigns accepted.
  function mediaKitStats({videos=[],handle="",joinedCount=null,collabsDone=null,now=Date.now()}={}){
    const live=(videos||[]).filter(v=>!v.state||String(v.state).toUpperCase()==="LIVE");
    const withViews=live.filter(v=>Number(v.views)>0);
    const views=withViews.reduce((a,v)=>a+Number(v.views),0);
    const pctRows=withViews.filter(v=>v.pctViewed!=null&&Number.isFinite(Number(v.pctViewed)));
    const pctBase=pctRows.reduce((a,v)=>a+Number(v.views),0);
    const pct=pctBase?pctRows.reduce((a,v)=>a+Number(v.pctViewed)*Number(v.views),0)/pctBase:null;
    // Every published video, most viewed first (the creator picks up to 8; the 8 first by default).
    const choices=live.slice().sort((a,b)=>(Number(b.views)||0)-(Number(a.views)||0)).slice(0,120)
      .map(v=>({aci:v.aci,title:v.title||"",views:Number(v.views)||0,thumb:v.thumb||"",url:handle?storefrontVideoUrl(handle,v.aci):""})).filter(v=>v.url);
    const top=choices.slice(0,MEDIA_KIT_MAX_VIDEOS);
    return {stats:{at:now,videos:live.length,views,pctViewed:pct==null?null:Math.round(pct),campaigns:joinedCount,collabsDone},top,choices,
      storefront:handle?`https://www.amazon.com/shop/${handle}`:""};
  }

  // Creator username from Amazon (25.41.0, owner's request 2026-11-10). The Associates
  // home page links the creator's storefront (amazon.com/shop/<handle>) and affiliate ID,
  // which do not change when the creator renames themselves in Creator Connections (that
  // display name comes from /connect/api/creators and can change). Seen on the owner's
  // account on 2026-11-10. Returns "" when the page has neither (no storefront).
  function creatorHandleFromHtml(html){
    const s=String(html||"");
    const m=s.match(/amazon\.[a-z.]{2,8}\/shop\/([A-Za-z0-9._-]{2,40})(?=[/?"'&#\\]|$)/)||s.match(/affiliateId(?:=|%3D)([A-Za-z0-9._-]{2,40})(?=[&"'#\\]|$)/);
    return m?m[1]:"";
  }

  // The number of the Amazon account itself, in the same page (seen in Associates on 2026-12-10, next to the
  // store ID). Unlike the creator ID it should not depend on the chosen store. "" when absent or ambiguous.
  function amazonCustomerFromHtml(html){
    const flat=String(html||"").replace(/&quot;/g,'"').replace(/\\+"/g,'"'), ids=new Set();
    for(const m of flat.matchAll(/"customer_?id"\s*:\s*"(A[A-Z0-9]{8,20})"/gi)) ids.add(m[1]);
    for(const m of flat.matchAll(/<meta\b[^>]*>/gi)) if(/name=["'](?:auth-)?customer[-_]?id["']/i.test(m[0])){ const v=(m[0].match(/content=["'](A[A-Z0-9]{8,20})["']/)||[])[1]; if(v) ids.add(v); }
    return ids.size===1?[...ids][0]:"";
  }

  // Amazon gives every new storefront a default handle ("influencer-e8cf5a08") until the
  // creator picks one. For those, the username is the storefront's public name instead
  // (owner's request, 2026-11-13).
  // Amazon default handles: "influencer-e8cf5a08" and "usereqrd1tq1yv" (seen 2026-11-30).
  // «Recientes» in Resultados (owner 2026-12-18): whole days since a brand's last message, by the
  // calendar of the person's computer (0 = today), or null without a date or older than `within` days.
  // 2026-12-19: only brands that answered, last 7 days.
  const RECENT_DAYS=7;
  // A message time from Amazon (epoch ms, as number or text, or an ISO date) → ISO, or null.
  function messageTimeIso(v){
    const n=Number(v), ms=Number.isFinite(n)&&n>1e12?n:Date.parse(String(v||""));
    return Number.isFinite(ms)&&ms>0?new Date(ms).toISOString():null;
  }
  function recentDays(iso,now=Date.now(),within=RECENT_DAYS){
    const at=Date.parse(iso||""); if(!Number.isFinite(at)||at>now+60000) return null;
    const day=ms=>{const d=new Date(ms);return Date.UTC(d.getFullYear(),d.getMonth(),d.getDate());};
    const n=Math.round((day(now)-day(at))/864e5);
    return n<=within?n:null;
  }
  const isDefaultCreatorHandle=h=>/^(influencer-[0-9a-f]{6,12}|user(?=[a-z]*\d)[a-z0-9]{8,12})$/i.test(String(h||"").trim());
  function storefrontNameFromHtml(html){
    const s=String(html||"");
    const decode=v=>v.replace(/\\u([0-9a-f]{4})/gi,(_,x)=>String.fromCharCode(parseInt(x,16))).replace(/&#39;|&#x27;/gi,"'").replace(/&quot;/gi,'"').replace(/&amp;/gi,"&");
    const raw=(s.match(/\\?"publicName\\?"\s*:\s*\\?"((?:[^"\\]|\\u[0-9a-fA-F]{4}){1,80})\\?"/)||[])[1]
      ??(s.match(/<title>\s*Página de Amazon de ([^<]{1,80}?)\s*<\/title>/i)||[])[1]
      ??(s.match(/<title>\s*([^<]{1,80}?)(?:&#39;|')s Amazon Page\s*<\/title>/i)||[])[1]
      ??"";
    return decode(raw).replace(/[\u0000-\u001f<>]/g,"").replace(/\s+/g," ").trim().slice(0,40);
  }
  // The version live in the Chrome Web Store (owner, 2026-12-05): Administración → En línea marks older
  // ones yellow. Update it the day Google approves a release (newer test builds count as up to date).
  const STORE_VERSION="25.68.0";

  // What's new (25.40.0, owner's request 2026-11-10). One entry per version with
  // something to tell, newest first, in Spanish (translations in lib/i18n.js). A small
  // fix with nothing to tell gets no entry, so it shows nothing.
  const RELEASE_NOTES=Object.freeze([
    {version:"25.68.0",items:["🙋 Me interesa: en la lista de campañas de Creator Connections, escríbele a una marca, o a varias a la vez, para pedir su producto. Ves el mensaje en inglés y en español antes de enviarlo.","💵 Ganancia por clics: en Mis ganancias, una tarjeta nueva dice cuánto te paga Amazon por los clics en tus enlaces (Sponsored), aunque nadie compre.","🔧 Mis ganancias: arreglamos el error que no dejaba actualizar en algunas cuentas, y el de «Este año» en Detalle por producto.","🟢 Campaña disponible: al tocar el aviso, el botón BUSCAR CAMPAÑAS parpadea para que sepas dónde seguir.","🕑 Recientes: ahora solo salen las marcas que te respondieron en los últimos 7 días.","🩺 Más arreglos: el número del Hospital en la barra de Amazon ya es el correcto, tu storefront se ve ordenado con videos de varios productos y, al pulsar Analizar, te quedas en la sección donde estabas."]},
    {version:"25.67.0",items:["💬 Mensajes predeterminados en un solo botón: en el chat de Creator Connections, «Mensajes predeterminados» los abre todos, y la tuerquita de al lado te lleva a editarlos o borrarlos.","🖥️ Chat más grande: el ícono junto a «Mensajes» agranda la ventana del chat para leer mejor, útil en pantallas pequeñas.","🕑 Recientes: en Resultados, las marcas con mensajes en los últimos 14 días, la más nueva arriba, y cuáles te escribieron y falta responder.","📍 Leer después: ahora está debajo de «Ver campañas», a la izquierda del chat, para dejar más espacio a la conversación.","⚠️ Errores más claros: si algo se detiene por un error, el aviso de arriba sale en rojo y con su propio sonido, en vez de decir «Listo».","👤 Tu nombre en Mila.Desk: en Tu cuenta eliges si usar el usuario del enlace de tu storefront o el nombre de tu storefront.","💳 Tu suscripción: si no se pudo cobrar al terminar tu prueba, o si está en pausa, la ventanita te dice qué hacer para seguir con tu mismo plan, sin comprar otro.","🔧 Arreglos: el acceso directo «Ganancias» ahora se llama «Informe de Amazon», para no confundirlo con «Mis ganancias»."]},
    {version:"25.66.0",items:["🎬 ¿Qué videos quieres revisar?: en Campañas para mis videos y en el Hospital escoges los más nuevos, los más viejos o un tramo, y «Seguir donde me quedé» continúa con los que faltan.","🤝 Campañas de la marca en el chat: debajo de la foto, un botón abre las campañas que tienes con esa marca: Activas, Completadas y Disponibles, con la foto del producto.","🩺 Hospital: en Recuperación, los videos que mejoraron salen solos a los 14 días, y los que no mejoraron se quedan hasta que los cambies otra vez o pulses «Dejarlo así».","📦 Lista de videos: si Amazon falla al darla, Mila.Desk lo intenta de nuevo y de otra forma antes de mostrar el error.","🔐 Sesión: si dejas la ventanita abierta mucho tiempo, se renueva sola; un código bueno ya no parece vencido.","🏷️ Etiquetas de tu storefront: salen antes y ya no muestran campañas que podían estar llenas, solo las que aceptaste.","🔧 Arreglos: puedes ver la contraseña mientras la escribes, y si Chrome bloquea Amazon, Mila.Desk te dice cómo permitirlo."]},
    {version:"25.65.0",items:["🖼️ Tu foto: el círculo de arriba en la ventanita muestra la foto de tu storefront, y se cambia sola si la cambias en Amazon.","🔎 Búsquedas de Amazon: cada producto muestra si tiene campaña (o si ya la aceptaste) y su %, el pago por clic, el descuento o cupón y si ya hablaste con la marca, con filtros arriba.","📌 La barra de Mila.Desk en Amazon se queda pegada arriba al bajar la página.","📊 Mis ganancias: escoge un mes en el Resumen, toca una barra de la gráfica para ver el detalle de ese día, y mira el resumen rápido con los bounties y el detalle por producto.","💰 ¿Vale la pena grabar?: ahora muestra cuánto paga Amazon por clic y el presupuesto, si tienes ese programa.","🩺 Hospital: «No revisar los videos sanos» salta los que salieron bien en las últimas 24 horas; los videos limitados ya no dicen «no publicado» y los que no tienen sonido salen en su pestaña «Sin sonido».","🔔 Sonidos: Mila.Desk suena al terminar, cuando hay una campaña disponible o si algo falla. Se apagan en Configuración.","🚫 Marcas tachadas: en los mensajes de Creator Connections dicen en rojo «NO ESCRIBIR» y el motivo.","✅ Campañas para mis videos: al aceptar una campaña, baja sola a «Campañas aceptadas sin video enviado» en cuanto Amazon la muestra.","📋 Pendientes más simple: las campañas que sigues, las campañas sin contenido y las colaboraciones sin terminar.","🔧 Arreglos: la traducción con IA ya no contesta un saludo corto en vez de traducirlo, y un análisis nuevo ya no choca con uno anterior."]},
    {version:"25.63.0",items:["📊 Mis ganancias: en el Área de trabajo ves lo que ganaste en Asociados, On-site y Creator Connections, por día, mes, año o desde que tienes Mila.Desk.","⏱️ No cierres esta página: mientras Mila.Desk trabaja, una etiqueta arriba te avisa; cuando termina, se pone verde.","🔐 Tu cuenta de Amazon: Mila.Desk te reconoce aunque cambies de tienda de Asociados, para que Premium no se cierre por error.","🛍️ Mi storefront: abre al instante y también se encuentra si tienes elegida otra tienda de Asociados.","💳 Empezar a pagar ya: si estás en prueba con tarjeta y quieres usar la IA, puedes terminar la prueba y pagar ahora, desde Configuración → Tu acceso. Antes ves el monto y confirmas.","🌐 Traducir tu respuesta: los botones salen encima de tus mensajes predeterminados, para que no se pierdan.","🩺 Hospital: si solo cambiaste los productos y el video ya salía bien, vuelve a «Sano» sin esperar 7 días.","🔧 Arreglos: avisos rojos más claros si algo falla al pagar, crear tu cuenta o entrar."]},
    {version:"25.62.0",items:["🩺 Hospital con dos botones: «Revisar mis videos» y «Revisar variantes». Mientras revisa, ves en grande «32 de 50».","🔴 Hospital: cada video rojo dice el motivo exacto (sin ASIN, el producto no se vende o no está disponible) y tiene su botón para editarlo en Amazon.","✋ Hospital: «Dejarlo así: no revisarlo más» en los videos rojos y naranjas. «No es el mismo producto» ahora se guarda en tu cuenta y ese color ya no se vuelve a revisar.","🎨 Etiquetar en Creator Hub: cada color que usas queda tachado con «✓ Usado» y ves «Ya usaste X de N».","📦 Campañas para mis videos: barra de progreso al aceptar y al enviar («Aceptando 2 de 5: marca»), y la foto del producto en cada campaña disponible.","⏱️ Si Amazon tarda más de un minuto en responder, Mila.Desk sigue con lo siguiente en vez de quedarse detenida."]},
    {version:"25.61.0",items:["🌐 Traducir en el chat de Creator Connections: debajo de cada mensaje, de la marca o tuyo, sale «Traducir» y la traducción al español sale en un cuadro debajo. Usa el traductor que trae Chrome, gratis y sin límite; con suscripción pagada, si Chrome no puede, traduce la IA (hasta 50 al día). Se apaga en Configuración → Funciones en Amazon.", "✍️ Tu respuesta en inglés: cuando escribes en el cuadro del chat salen «Traducir con Google», que cambia tu texto al inglés (con «Deshacer»), y, con suscripción pagada, «Traducir con IA», que corrige y mejora tu mensaje y te muestra el inglés con su español para que elijas «Usar esta respuesta». Nunca se envía solo.", "🩺 Hospital con «Consulta» y «Recuperación»: cuatro estados (Urgente, Hay que cambiarlo, En observación, Sano), «Qué hacer hoy» con los 5 videos que más lo necesitan, y la medición de cada arreglo desde que Amazon lo aprueba.", "🗑️ Hospital: en un video con varios productos, cada ASIN sale en verde o en rojo, y «Quitar ese producto del video» abre la edición en Amazon con el producto no disponible marcado en rojo. También «Buscar el producto nuevo» y buscar el mismo producto en otras páginas.", "🔎 Filtrar campañas: «Todas las campañas abiertas» es el botón principal, «Free Samples de la comunidad» pasa a ser un filtro y cada campaña tiene «Escribir a la marca».", "⏳ «Progreso del análisis» sale arriba de todo mientras corre, y un análisis que deja de avanzar ya no se queda «en curso» para siempre.", "💬 Configuración → Comunidad: «Dejar una reseña» y «Unirme a la comunidad de WhatsApp»."]},
    {version:"25.60.0",items:["📣 Encuestas en los avisos: algunos avisos traen una pregunta con botones para responder (por ejemplo «Voy a asistir» o «No puedo ir»). Tu respuesta le llega a Mila.Desk y el aviso se cierra.","🪪 Visitas de tu media kit: en el Área de trabajo, al abrir «Mi media kit», la tarjeta «Con Mila.Desk» muestra cuántas veces abrieron tu media kit publicado y cuántas en los últimos 7 días. Solo se cuenta el número, nada de quién lo visitó.","🏆 «Con Mila.Desk»: en el Área de trabajo, encima del Tiempo ahorrado, ves lo que llevas logrado con cada herramienta: campañas aceptadas y videos enviados, marcas a las que les escribiste y cuántas te respondieron, mensajes predeterminados usados, videos arreglados en el Hospital, videos descargados y pines creados.","▶️ «Analizar» ya no se detiene si no tienes Creator Connections abierto: Mila.Desk lo abre solo y empieza.","🆓 «Analizar conversaciones», Resultados y Colaboraciones son gratis: se arregló que a quien no tenía Premium le pedía activarlo al analizar.","⏳ Si pulsas «Analizar» mientras ya hay un análisis en marcha, sigue el que estaba y ves su progreso (antes lo daba por fallido).","💬 WhatsApp de la marca: en Colaboraciones, junto al correo y el formulario, guardas el WhatsApp de la marca y lo abres con un clic. Se guarda en tu cuenta.","🩺 Hospital: a los videos que ya no tienen dónde mostrarse les salen «Eliminar en Amazon» (abre tu lista de videos con ese video marcado en rojo y el botón «Eliminar» a la vista) y «Ocultar del Hospital»."]},
    {version:"25.59.0",items:["🧭 Barra de Mila.Desk en Amazon: tus herramientas y accesos directos arriba de Amazon y Creator Connections. Cada herramienta se abre en un cuadro encima de la página y sigue donde la dejaste al cerrarla. Se oculta con «Ocultar» o se apaga en Configuración → Funciones en Amazon.","⭐ Marcas VIP: en el chat de Creator Connections pulsa «★ VIP» para marcar a las marcas de confianza. Salen con estrella y borde dorado en la lista de Mensajes, primero en Colaboraciones y con estrella en Resultados y en «Escribir a marcas».","🔗 Enlaces en el chat: en Creator Connections, los enlaces y los ASIN que te mandan las marcas se abren con un clic en una pestaña nueva (en naranja). Se apaga en Configuración → Funciones en Amazon.","🌗 La barra de Mila.Desk sigue tu apariencia (oscuro, claro o automático) y tu color.","✉️ Correo o formulario: en Colaboraciones, a las marcas que piden escribirles por correo o llenar un formulario les guardas el correo (se copia con un clic) y el enlace del formulario. Filtro «Correo o formulario». Se guarda en tu cuenta.","✨ «ÁREA DE TRABAJO PREMIUM» en la ventanita abre el Área de trabajo con todas las herramientas (antes «Kit de trabajo»).","⏱ Tiempo ahorrado de hoy: la tarjeta del Área de trabajo muestra lo que ahorraste hoy (empieza de nuevo a las 12 de la medianoche) y el total. El detalle trae día por día y cada herramienta.","🤝 En Resultados, junto a «＋ COLAB.», el botón «ESTADO» agrega la marca a Colaboraciones ya con su etapa, de una vez; en las que ya están, muestra su etapa y la cambia ahí mismo.","🔴 Leer después: en el chat de Creator Connections pulsa «● Leer después» (encima del cuadro de mensaje) y la marca queda con un puntito rojo de Mila.Desk en la lista hasta que le respondas o pulses «✓ Ya lo leí». Se guarda en tu cuenta.","📬 Antes de analizar, Mila.Desk revisa si tienes chats sin leer (con el puntito rojo de Amazon), porque al analizar Amazon les quita el puntito. Te avisa cuáles son: puedes ir a leerlos o analizar igual, y entonces les pone su propio puntito rojo.","📚 Sin topes al leer: el Hospital, Campañas para mis videos, Descargar mis videos, Buscar campañas y Lo que ya compré leen todo lo que Amazon tenga (antes hasta 2,000 videos, 2,000 campañas y 400 pedidos)."]},
    {version:"25.58.0",items:["🔔 Campañas nuevas para tus videos: una vez al día Mila.Desk revisa los productos de tus videos y, si hay campañas nuevas, te avisa con un número en el icono y una tarjeta en la ventanita.",
      "🎨 Colores que faltan: el Hospital de videos te avisa cuando tu video está en un solo color y te dice qué colores agregar, y en Creator Hub, al etiquetar, salen esos colores con «Usar este ASIN».",
      "📤 Campañas de mis videos: al aceptar, la campaña pasa sola a «aceptadas sin video enviado» para que envíes tu video, y en «Enviados hoy» cada envío tiene el enlace de la campaña y del video.",
      "💬 Pregúntale a Mila (Premium): el botón redondo abajo a la derecha responde tus dudas sobre cómo usar Mila.Desk.",
      "🛒 En la página del producto, el ASIN se copia con un clic; en el carrito ves «¿Vale la pena grabar?» debajo de cada precio, y «Lo que ya compré» puede revisar todos los años.",
      "📅 Cada mes, una tarjeta en la ventanita te dice cuánto tiempo te ahorró Mila.Desk el mes pasado.",
      "🔧 Arreglos: una campaña que acabas de aceptar ya no vuelve a salir como disponible, y si tienes muchos videos, ahora se revisan todos (hasta 2,000; antes solo unos 400)."]},
    {version:"25.57.0",items:["🔎 Buscar campañas (Kit Premium): encuentra campañas por cupos (más de 100, 500, 1,000…), cupos libres, comisión y fecha de cierre, también las de todas las marcas de Free Samples. Ábrelo con el botón «Buscar campañas» en Creator Connections.",
      "🌙 Amazon en modo oscuro: enciéndelo en Configuración → Personalización. Amazon y Creator Connections se ven oscuros y las fotos de los productos conservan su color.",
      "🔆 Modo claro: el Área de trabajo y el Kit Premium siguen la apariencia que elijas (oscuro, claro o automático).",
      "🩺 Hospital de videos: cuando cambias el título o la portada de un video, Mila.Desk lo sigue durante 7 días y te dice si funcionó.",
      "📊 Accesos directos nuevos: «Guía de uso» y «Ganancias», que abre tu informe de ganancias de Asociados.",
      "⚙️ Área de trabajo: Configuración ahora es la tuerca junto al título, y el Kit Premium se ve en dorado.",
      "🔧 Arreglos: el Kit Premium ya no pide activar Premium por error justo después de actualizar, y los nombres automáticos de Amazon («user…») se cambian por tu nombre del storefront."]},
    {version:"25.56.0",items:["🖥️ Área de trabajo: todo Mila.Desk en una pestaña grande, con el menú a la izquierda y tus accesos directos a la derecha. Ábrela con «ÁREA DE TRABAJO» en Analizar.",
      "⏱️ Tiempo ahorrado: abajo a la derecha del área de trabajo ves cuánto tiempo te ha ahorrado Mila.Desk, con el detalle por herramienta. Es un cálculo aproximado.",
      "🤝 Colaboraciones: dos etapas nuevas, «Pendiente de disponibilidad» y «Contactar más adelante». En el chat de Creator Connections puedes quitar una colaboración con ✕.",
      "💬 Lista de chats: los botones «Colab» y «Estado» encima de la lista muestran u ocultan la marca de colaboración y la etapa de cada marca.",
      "📤 Campañas de mis videos: «Enviados hoy» te muestra los videos que enviaste hoy, con la hora y el enlace, en todas tus computadoras.",
      "🔐 Tu cuenta se usa en una computadora a la vez: al entrar en otra, se cierra la sesión en la anterior.",
      "🔧 Arreglos: mensajes más claros cuando no hay conexión o no se encuentra tu storefront, y tu cuenta de Amazon se reconoce aunque tengas varias tiendas de Asociados."]},
    {version:"25.55.0",items:["✨ Títulos con IA en Creator Hub: junto a «Título», Mila.Desk te propone 5 títulos de 60 caracteres o menos para tu video, con tu estilo y los datos del producto etiquetado. Para suscripciones pagadas.",
      "🏷️ Etiquetar productos: junto a «Buscar en Amazon» salen tus campañas aceptadas con todos sus productos, y «Usar este ASIN» lo busca por ti.",
      "🩺 Hospital de videos: te dice cuántas veces sale cada video («Sale en X de cada 10 visitas»), marca en amarillo los que salen poco y trae una revisión semanal con IA que te dice qué cambiar primero (para suscripciones pagadas). Ya no muestra borradores.",
      "✉️ Radar: en las campañas grises (cupo completo) ahora puedes escribir a la marca, ver el producto o abrir la campaña.",
      "📨 Mensajes a marcas: cada campaña muestra la foto y el nombre de su producto.",
      "🧰 Kit Premium: una barra para pasar de una herramienta a otra. Pinterest llega pronto.",
      "⬇ Descargar mis videos: marca los que quieras o «Descargar todos», en un solo ZIP o uno por uno a tu carpeta de Descargas.",
      "🎟️ Panel de mentoras e influencers: al copiar un código queda tachado al final de la lista; si la persona no lo usó, lo vuelves a poner disponible.",
      "💳 Si usaste un código con tarjeta y te falta ponerla, Mila.Desk te muestra los pasos para terminar. Si no te llegó el correo de confirmación, ahora puedes pedir otro.",
      "🛍️ ¿Solo tienes Amazon Asociados, sin Creator Connections? Ya puedes empezar tu prueba gratis de Premium.",
      "🔒 Tu cuenta de Mila.Desk queda ligada a tu cuenta de Amazon. Si en este Chrome se abre otra cuenta de Amazon, Premium se pausa hasta que vuelvas a la tuya.",
      "🧰 Kit Premium: si todavía no tienes Premium, te muestra cómo activarlo con un solo botón.",
      "🗑️ Eliminar tu cuenta: primero te pide cancelar tu suscripción en Paddle, para que no se te siga cobrando.",
      "🔧 Arreglos: el Hospital y el panel de afiliado abren bien, y el análisis completo de conversaciones tiene más espacio para guardarse."]},
    {version:"25.53.1",items:["🎯 Galería y carrusel más exactos: Amazon muestra solo una parte de los videos en cada visita, así que Mila.Desk ahora revisa varias veces antes de decir que tu video no aparece."]},
    {version:"25.53.0",items:["🩺 Hospital de videos: revisa todos tus videos y te dice cuáles muestra Amazon (en verde) y cuáles no salen ni en la galería ni en el carrusel (en rojo). También te avisa si tu video está en otra variante que la de tu campaña.",
      "🚫 Marcas tachadas: tacha las marcas que no envían muestras o que no responden. Salen tachadas en el Radar y en tus campañas, y nunca reciben mensajes masivos.",
      "💡 Sugerencias: si en un chat una marca dice que no envía muestras, Mila.Desk te sugiere tacharla en Mensajes a marcas.",
      "🔥 Nota del 1 al 10: «¿Vale la pena grabar?» ahora le pone nota a cada producto, en su página y en «Lo que ya compré».",
      "⏸️ Ventas: «¿Qué se vendió?» se apaga por ahora, mientras lo mejoramos."]},
    {version:"25.52.0",items:["🪪 Media kit: arma tu página para marcas con tus números, tus mejores videos, tus tarifas y tu contacto, y compártela con un enlace. Tú eliges qué se muestra.",
      "🤔 En la página de un producto, «¿Vale la pena grabar?» te dice cuántos influencers ya tienen video, sus ventas del mes, el ranking y si hay campaña.",
      "⬇ Kit de trabajo: descarga tus videos publicados en MP4, la revisión de tu tienda y «Lo que ya compré» con campaña abierta.",
      "🎁 Free Samples: filtro «Solo marcas con campañas disponibles».",
      "🔧 Vuelve el botón «＋ Colaboración» en el chat de Mensajes (Amazon cambió la página)."]},
    {version:"25.51.0",items:["📦 Colaboraciones: nuevo estado «Por responder», para las marcas que vas a contestar más tarde.",
      "🎬 Campañas de mis videos: los videos que ya enviaste salen de la lista y hay un botón «↻ Actualizar».",
      "🎁 Free Samples: cada marca dice cuántas campañas tiene disponibles."]},
    {version:"25.50.0",items:["☁️ Tu historial de Mensajes a marcas, la lista de Insistir, tus mensajes guardados, tus plantillas y tus datos de Ventas ahora tienen copia en la nube: no se pierden si cambias de computadora."]},
    {version:"25.49.0",items:["📌 En la página de una campaña, el Radar tiene «Insistir a esta marca»: la marca pasa a la lista de Insistir de Mensajes a marcas."]},
    {version:"25.48.0",items:["📤 Campañas de mis videos: envía tu video a las campañas aceptadas que aún no tienen contenido, con un botón, y si quieres avísale a la marca. Nada se envía sin tu clic."]},
    {version:"25.47.0",items:["📌 Mensajes a marcas: marca con el alfiler las marcas que no te responden, revisa si ya te contestaron y vuelve a escribirles una vez por semana. Las marcas ahora se cargan de 100 en 100."]},
    {version:"25.46.0",items:["📨 Mensajes a marcas: busca marcas con campañas abiertas por categoría y envíales tu mensaje con un botón. Mila.Desk te avisa con cuáles ya hablaste."]},
    {version:"25.45.0",items:["📋 ⑤ TAREAS ahora se llama ⑤ PENDIENTES.","📤 Pendientes muestra tus campañas aceptadas a las que todavía no les enviaste contenido, con los días que les quedan."]},
    {version:"25.44.0",items:["✅ «Campañas de mis videos»: marca las campañas disponibles y acéptalas todas con un botón, sin ir una por una. Nada se acepta sin tu clic.","🔆 Las campañas disponibles se ven mucho más en Video Intelligence, y en «Campañas de mis videos» los videos con campaña disponible salen primero.","⚙️ Configuración más ordenada: tu cuenta y tu usuario en un solo cajón, lo que más usas arriba y el respaldo de datos junto al final."]},
    {version:"25.43.0",items:["⭐ Sigue campañas desde el Radar: en ⑤ Tareas ves cuántos cupos les quedan, con un color que avisa cuando se están acabando. Se guardan en tu cuenta.","＋ En Free Samples puedes agregar varias marcas de tus colaboraciones de una vez."]},
    {version:"25.42.0",items:["✅ ⑤ TAREAS: tus campañas aceptadas que cierran pronto sin video, las campañas disponibles para tus videos y tus colaboraciones sin terminar, en una sola lista."]},
    {version:"25.41.0",items:["👤 Tu usuario de Mila.Desk se toma de tu cuenta de Amazon (el de tu tienda) y ya no depende del nombre que pongas en Creator Connections."]},
    {version:"25.40.0",items:["🆕 Novedades: después de cada actualización verás aquí qué cambió. Para volver a verlas, pulsa «🆕 Novedades» abajo del todo."]},
    {version:"25.39.0",items:["📊 «¿Qué se vendió?» tiene su propia página: ábrela con el botón que aparece en tus informes de Amazon.","Ventas recuerda más productos, así identifica más ventas.","Ventas muestra lo que ganaste cada día con Creator Connections."]},
    {version:"25.38.0",items:["＋ Guardar en el chat: guarda como mensaje rápido lo que escribiste en el cuadro.","🎬 Campañas de mis videos: tus videos con sus campañas de Creator Connections.","🎛 Funciones en Amazon: enciende o apaga cada cosa que Mila.Desk muestra en Amazon.","✕ Ahora puedes cancelar un análisis."]},
    {version:"25.37.0",items:["Suscripción Premium con Paddle."]},
    {version:"25.36.0",items:["🌐 Mila.Desk en inglés: elige el idioma en Configuración."]}
  ]);
  function compareVersions(a,b){
    const pa=String(a||"").split(".").map(n=>parseInt(n,10)||0), pb=String(b||"").split(".").map(n=>parseInt(n,10)||0);
    for(let i=0;i<Math.max(pa.length,pb.length);i++){ const d=(pa[i]||0)-(pb[i]||0); if(d) return d>0?1:-1; }
    return 0;
  }
  // Notes newer than lastSeen, up to the installed version. No lastSeen → nothing
  // (a new install sets it to the installed version, so it never sees old notes).
  // Avisos en vivo (owner, 2026-12-03): the newest active notice, not expired, that this person
  // has not closed since it was last sent (seen = {id: sent_at}). «Enviar de nuevo» changes sent_at.
  // Miami time (owner, 2026-12-03): notice times are always written and shown in Miami's time zone.
  const MIAMI_TZ="America/New_York";
  function miamiWall(ms){
    const p={}; for(const x of new Intl.DateTimeFormat("en-US",{timeZone:MIAMI_TZ,hourCycle:"h23",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit"}).formatToParts(new Date(ms))) p[x.type]=x.value;
    return Date.UTC(+p.year,+p.month-1,+p.day,+p.hour%24,+p.minute,+p.second);
  }
  // "2026-12-03T19:30" (a datetime-local value) read as Miami time → ISO in UTC.
  function miamiToIso(local){
    const m=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(local||"")); if(!m)return null;
    const wall=Date.UTC(+m[1],+m[2]-1,+m[3],+m[4],+m[5]); let t=wall;
    for(let i=0;i<2;i++) t=wall-(miamiWall(t)-t);
    return new Date(t).toISOString();
  }
  function miamiText(iso,locale="es-DO"){
    const ms=Date.parse(iso||""); if(!Number.isFinite(ms))return "";
    return new Intl.DateTimeFormat(locale,{timeZone:MIAMI_TZ,weekday:"long",day:"numeric",month:"long",hour:"numeric",minute:"2-digit",hour12:true}).format(new Date(ms));
  }
  // 📲 Publicar en redes (2026-12-04): each network's limit, where its upload page is, and whether ManyChat works there.
  const SOCIAL_NETS={
    instagram:{name:"Instagram",max:2200,manychat:true,upload:"https://www.instagram.com/"},
    facebook:{name:"Facebook",max:5000,manychat:true,upload:"https://business.facebook.com/latest/reels_composer"},
    tiktok:{name:"TikTok",max:4000,manychat:false,upload:"https://www.tiktok.com/tiktokstudio/upload"},
    pinterest:{name:"Pinterest",max:500,titleMax:100,manychat:false,upload:"https://www.pinterest.com/pin-creation-tool/"}
  };
  // The text that goes out on one network: hers, plus (only if missing) the ManyChat line, «link in bio» and the
  // Associates disclosure Amazon asks for on social media (#CommissionsEarned). Pinterest carries the link itself.
  function socialText({text="",network="instagram",word="",bio=true,disclose=true,lang="es"}={}){
    const net=SOCIAL_NETS[network]||SOCIAL_NETS.instagram, es=lang!=="en", out=[String(text).trim()];
    const w=String(word||"").trim().replace(/["«»]/g,"").slice(0,30).toUpperCase(), has=re=>re.test(out[0]);
    if(w&&net.manychat){ if(!has(new RegExp("\\b"+w.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")+"\\b","i"))) out.push(es?`Comenta «${w}» y te envío el enlace por mensaje.`:`Comment "${w}" and I'll send you the link.`); }
    else if(bio&&network!=="pinterest"&&!has(/perfil|\bbio\b|profile/i)) out.push(es?"El enlace está en mi perfil.":"Link in my bio.");
    if(disclose&&!has(/#CommissionsEarned|#ad\b|#publicidad/i)) out.push("#CommissionsEarned");
    return out.filter(Boolean).join("\n\n");
  }
  // The owner's poll on a notice (2026-12-05): her question and 2 to 4 answers, or null (no poll).
  function announcementPoll(p){
    const options=(Array.isArray(p&&p.options)?p.options:[]).map(o=>String(o||"").trim().slice(0,60)).slice(0,4);
    return options.length>=2&&options.every(Boolean)?{q:String(p.q||"").trim().slice(0,200),options}:null;
  }
  // audience (2026-12-09): the person's group from my_audience(); admins and unknown (null) see every notice.
  function pickAnnouncement(rows,seen,now=Date.now(),audience=null){
    const https=u=>/^https:\/\/\S+$/.test(u||"")?u:"";
    for(const a of Array.isArray(rows)?rows:[]){
      if(!a||!a.id||!a.title||!a.body||a.active===false)continue;
      if(a.audience&&a.audience!=="all"&&audience&&audience!=="admin"&&a.audience!==audience)continue;
      if(a.expires_at&&Date.parse(a.expires_at)<=now)continue;
      if(a.starts_at&&Date.parse(a.starts_at)>now)continue;
      // Scheduled (2026-12-04): its start and its reminder count as sends once their time comes.
      const sent=[a.sent_at,a.starts_at,a.remind_at].filter(x=>x&&Date.parse(x)<=now).sort((x,y)=>Date.parse(y)-Date.parse(x))[0]||a.sent_at;
      if(seen&&seen[a.id]===sent)continue;
      return {id:String(a.id),title:String(a.title).slice(0,120),body:String(a.body).slice(0,2000),
        link:https(a.link_url),linkLabel:String(a.link_label||"").slice(0,60),
        link2:https(a.link2_url),link2Label:String(a.link2_label||"").slice(0,60),until:a.expires_at||"",sent_at:sent,poll:announcementPoll(a.poll),
        // English version and picture (2026-12-09); the English one is used only when both texts are there.
        titleEn:a.title_en&&a.body_en?String(a.title_en).slice(0,120):"",bodyEn:a.title_en&&a.body_en?String(a.body_en).slice(0,2000):"",image:https(a.image_url)};
    }
    return null;
  }
  // The notice's title and text in the person's language: English when it has an English version.
  function announcementText(n,locale){
    return /^en/i.test(String(locale||""))&&n&&n.titleEn&&n.bodyEn?{title:n.titleEn,body:n.bodyEn}:{title:n?n.title:"",body:n?n.body:""};
  }
  function releaseNotesSince(lastSeen,current,notes=RELEASE_NOTES){
    if(!lastSeen) return [];
    return notes.filter(n=>compareVersions(n.version,lastSeen)>0&&compareVersions(n.version,current)<=0);
  }
  // The notes keep their leading emoji (it is also the translation key); on screen it is drawn
  // as this line icon (owner's request 2026-11-29: icons instead of emojis). Unknown → "sparkles".
  const NOTE_ICONS={"🔎":"search","🌙":"moon","🖥️":"monitor","⏱️":"clock","🤝":"users","💬":"message-square","📤":"upload","🔐":"shield-check","✨":"sparkles","🏷️":"tag","🩺":"stethoscope","✉️":"mail","📨":"inbox","🧰":"briefcase","⬇":"download","🎟️":"ticket","💳":"credit-card","🛍️":"shopping-bag","🔒":"lock","🗑️":"trash-2","🔧":"wrench","🎯":"target","🚫":"ban","💡":"lightbulb","🔥":"flame","⏸️":"pause","🪪":"id-card","🤔":"circle-help","📦":"package","🎬":"clapperboard","🎁":"gift","☁️":"cloud","📌":"pin","📤":"upload","📋":"list","✅":"circle-check","🔆":"sun","⚙️":"settings","⭐":"star","👤":"user","🆕":"sparkle","📊":"chart-column","＋":"plus","🎛":"sliders-horizontal","🌐":"globe","🕑":"clock","📍":"map-pin","⚠️":"triangle-alert"};
  // One note as a card for the Novedades poster (owner's request 2026-11-21): the leading
  // emoji gives the icon and a short part before ":" is the title ("🪪 Media kit: arma…").
  function releaseNoteParts(text){
    let s=String(text||"").trim(), icon="✨", title="";
    const m=s.match(/^([^\p{L}\p{N}\s«"(¿¡]+)\s+(.+)$/su); if(m){ icon=m[1]; s=m[2]; }
    const c=s.indexOf(": "); if(c>0&&c<=40){ title=s.slice(0,c); s=s.slice(c+2); s=s.charAt(0).toUpperCase()+s.slice(1); }
    return {icon,name:NOTE_ICONS[icon]||"sparkles",title,text:s};
  }

  // 📌 Pinterest shows as «Próximamente» (owner's request 2026-11-26): the button and the Kit bar
  // show it with the tag and the page explains what is coming. false = the tool opens.
  // 🧯 Errores (owner, 2026-12-02): what failed, cleaned before it leaves the computer. No links
  // (they can carry tokens), emails, long codes or numbers; extension paths keep only the file name.
  // Offline and «tab closed» noise is not an error worth reporting (null).
  const ERROR_NOISE=/Failed to fetch|NetworkError|Load failed|network error|message port closed|message channel closed|Receiving end does not exist|Could not establish connection|Extension context invalidated|The user aborted|AbortError|ResizeObserver loop/i;
  function cleanError(message){
    let s=String(message??"").replace(/^(Uncaught\s+)?(\(in promise\)\s*)?/i,"");
    if(!s.trim()||ERROR_NOISE.test(s)) return null;
    s=s.replace(/chrome-extension:\/\/[a-p]{32}\/([\w./-]+)/g,"$1")
      .replace(/\b(?:https?|wss?):\/\/\S+/gi,"[enlace]")
      .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g,"[correo]")
      .replace(/\b(?:Bearer\s+|(?:access_token|token|apikey|key|cookie|password)\s*[:=]\s*)\S+/gi,"[dato]")
      .replace(/[A-Za-z0-9_-]{24,}/g,"[código]")
      .replace(/\d{5,}/g,"[número]")
      .replace(/\s+/g," ").trim();
    return s?s.slice(0,160):null;
  }
  // Chrome's raw «disk full» error (FILE_ERROR_NO_SPACE) in words, inside whatever sentence carries it
  // (a creator's Hospital stopped with it, owner 2026-12-22).
  function plainError(message){
    return String(message??"").replace(/(?:IO error:[^\n]*?)?FILE_ERROR_NO_SPACE(?:\s*\([^)]*\))?/g,()=>tr("Tu computadora no tiene espacio en el disco y Chrome no puede guardar. Libera espacio, cierra Chrome, ábrelo y vuelve a intentarlo."));
  }
  const PINTEREST_SOON=true;
  root.MilaCore=Object.freeze({
    PINTEREST_SOON,cleanError,plainError,
    amazonCustomerFromHtml,RELEASE_NOTES,compareVersions,PRESENCE_EVERY_MIN,PRESENCE_ONLINE_MIN,presenceSummary,presenceStart,useKey,useWanted,useTrack,usePageName,useAmazonName,useWatch,USE_GROUPS,useLabel,amazonLinkMessage,subscriptionBlocksDelete,releaseNotesSince,pickAnnouncement,announcementPoll,announcementText,SOCIAL_NETS,socialText,miamiToIso,miamiText,releaseNoteParts,creatorHandleFromHtml,isDefaultCreatorHandle,storefrontNameFromHtml,RECENT_DAYS,recentDays,messageTimeIso,buildTasks,TASK_DONE_STAGES,tasksShareText,ORDER_FILTERS,ordersPageUrl,mergeOrderItems,presenceAdd,presenceStats,presenceText,presenceSplit,titleLogUpdate,mergeTitleLog,mergePresence,videoLooks,videoChangeStatus,videoChangeHistory,videoChangesReady,coverId,CHANGE_TEST_DAYS,productAvailabilityFromHtml,productBulletsFromHtml,asinByImageFromSearchHtml,productBrandFromHtml,searchResultsFromHtml,likelyReplacements,rowsToRemove,hospitalRecovery,hospitalLeavesAt,storeReviewGroups,MEDIA_KIT_NETWORKS,MEDIA_KIT_MAX_VIDEOS,storefrontPhotoFromHtml,mediaKitSlug,isMediaKitSlug,cleanMediaKit,mediaKitStats,videoHlsFromHtml,storefrontVideoItems,hlsBestVariant,hlsSegments,videoFileName,MEDIA_KIT_PROOF_TYPES,MEDIA_KIT_PROOF_MAX,mediaKitProofType,TASK_SHARE_SECTIONS,watchLevel,watchedCampaign,campaignAcceptBody,
    decodeBase64Loose,extractEntityId,conversationStorageKey,analyzeContextToken,summarizeKeyDiagnostics,
    buildEntityKeyMap,resolveStorageKey,dedupeResultsByEntity,mergeCloudAndLocalResults,cloudSyncPlan,newestUpdatedAt,
    lastMessageIso,buildEntityIndex,needsAnalysis,groupRowsByColumns,runPool,
    buildConversationUpsertRow,shouldSyncResult,isRetryableStatus,retryAsync,paginateConversationIndex,
    dedupeByContextToken,USER_BOUND_LOCAL_KEYS,filterBackupData,filterRestoreData,vipBrandsFor,setVipBrand,VIP_BRANDS_MAX,unreadChannelBrands,chatLinkParts,collabContact,creatorDeleteUrl,chatMessageBody,translationKey,translationCacheKeep,TRANSLATION_CACHE_MAX,TRANSLATE_MAX_CHARS,dayKey,STORE_VERSION,achievements,mediaKitViews,timeSavedAddDay,timeSavedByDay,TIME_SAVED_DAYS,ACTIVE_ANALYSIS_STATES,
    isAnalysisActive,analysisStatusLabel,analysisFinishedLabel,chunk,
    formatMoney,formatRevenueFloor,estimateMonthlyRevenue,placementUnverifiedReason,
    parseAmazonPrice,addPriceObservation,summarizePriceHistory,formatPriceHistory,formatShortDateEs,
    isCreatorVideoId,isBrandVideoId,isProductVideoId,parseRelatedVideosHtml,extractCarouselIds,extractVideoTitles,sampleVideoIds,parseRelatedVideoCards,summarizeVideoPool,parseBestSellersRank,
    computeVideoPlacement,placementContextNote,recordAdvice,
    onsiteRateRange,formatPercentEs,formatOnsiteCommission,realRateBreakdown,
    createPacer,amazonRequestClass,walkTokenPages,toJoinedCampaign,uniqueBy,campaignSearchRows,clickPayFromSearch,
    toOpenOpportunities,matchJoinedCampaigns,bannedCoverWord,spanishWord,hospitalSkip,videoPick,pickFresh,campaignWatchBlock,searchTileDeal,searchMark,searchMarkShown,chooseProductCampaign,parseBoughtBadge,formatBoughtLabel,
    mergeDemandObservation,
    toRadarRow,extractRadarRows,mergeRadarRow,radarFromDetailText,formatBudgetShort,normalizeBrand,freeSampleBrandSet,freeSampleCampaignUrl,SAMPLE_CATEGORIES,knownSampleCategories,brandCategoryNodes,sampleCategoryNames,sampleCategoryOptions,matchesSampleCategory,uniqueBrandNames,freeSampleDuplicate,conversationPositionHint,staleViCacheKeys,radarKey,radarStatus,
    SAVED_MESSAGE_LIMITS,ADDRESS_MESSAGE_ID,defaultSavedMessages,normalizeSavedMessages,fillMessageTemplate,savedMessageParts,tooLongParts,
    storefrontVideoUrl,creatorEditUrl,isStorefrontVideoUrl,videoSubmissions,closedElsewhere,otherAccountInChrome,maskEmail,TIME_SAVED,timeSavedAdd,timeSavedSummary,monthSummary,campaignWatchMerge,timeSavedDevices,timeSavedTotals,formatSaved,timeSavedCount,BACKUP_DOCS,BACKUP_ALWAYS_MERGE,BACKUP_MAX_BYTES,sameData,mergeBackupDoc,backupSize,
    INTEREST_TEMPLATE,INTEREST_MAX,interestMessage,interestRows,acceptOutcome,
    OUTREACH_LIMITS,outreachBrandRows,campaignFilterRows,campaignFilterView,campaignProductGroups,asinInfoBody,asinInfoProducts,affiliateLink,asinFromText,shortProductName,pinTexts,outreachLabel,outreachAnalysisMap,outreachParts,outreachSendOk,outreachChat,addOutreachHistory,
    recordScore,siblingsFromHtml,variantNamesFromHtml,colorSiblingsFromHtml,variantNeeds,sharedCampaignList,variantSearchRows,otherVariantOpen,hospitalStoreItems,saysNoSamples,noSampleSuggestions,BLOCK_REASONS,addBlockedBrand,blockedEntry,blockedReasonText,FOLLOW_UP_DAYS,FOLLOW_UP_NO_REPLY,outreachNextAllowed,outreachTooSoon,addFollowUp,followUpView,brandAnsweredLast,
    CODE_BATCH_LIMIT,groupBetaCodes,codeBatchCsv,mentorStudentState,mentorSummary,ALLIANCE_MONTHS,mentorFreeYearEnd,firstPaidCharge,earningsSummary,usdToDop,earningsCsv,earningsChunks,earningsMonths,earningsDayRow,earningsMerge,earningsPpcTotal,EARNING_PERIODS,earningsPeriod,earningsView,EARN_DETAIL_PERIODS,earningsDetailPeriod,earningsDetail,mentorCommissions,COMMISSION_MIN_CENTS,onlinePeople,storefrontUrl,PLAN_LABELS,PRESENCE_IDLE_DAYS,freeDaysLeft,partnerActivity,
    ORIGIN,ACCESS_PLAN_LABELS,normalizeAccess,describeAccess,accessPlanLabel,trialOffer,profileInitial,identifiedSalesDays,redeemMessage,FEEDBACK_LIMITS,feedbackBrowser,feedbackCheck,feedbackMessage,
    COLLAB_STAGES,findCollaborationKey,parseReportMoney,parseSalesRow,mergeSalesDays,normalizeCcDays,mergeCcDays,withCcEarnings,salesCatalog,salesProductsKey,SALES_PANEL_ENABLED,parseLinkedProductRow,salesLinkedKey,keepLinkedProducts,ownSalesCatalog,keepSalesProducts,salesProductFromFacts,addSalesProducts,pricesForDate,deduceDaySales,isConversationListMarker,isCreatorConnectionsUrl,pickConversationTab,ANALYSIS_SNAPSHOT_KEYS,cancelledAnalysisState,FEATURE_SWITCHES,normalizeFeatures,videoCoverUrl,videoDurationSecs,videoCoverStats,videoHealth,acceptedCampaignUrl,campaignIdFromUrl,sameBrand,acceptedCampaignsForBrand,mergeAcceptedCampaigns,unlinkedAcceptedCampaigns,chatCampaignRows,chatOpenCampaignRows,campaignLabel
  });
})(typeof globalThis!=="undefined"?globalThis:self);
