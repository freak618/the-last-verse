#!/bin/sh
# Run by Cloudflare when it builds the music site from freak618/the-last-verse-music. The songs are only copied, never changed.
set -e
S=$(cd music && for f in *; do [ -f "$f" ] && printf '"/music/%s":%s,' "$f" "$(wc -c < "$f" | tr -d ' ')"; done)
cat > _cf_worker.js <<JS
const SIZE={${S}};
JS
cat >> _cf_worker.js <<'JS'
/* songs with skipping: players ask for a piece of the file (iPhones insist on it), and plain asset hosting always sends the whole thing */
const H={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Range','Access-Control-Expose-Headers':'Content-Range, Content-Length, Accept-Ranges','Accept-Ranges':'bytes','Cache-Control':'public, max-age=86400'};
export default{async fetch(q,env){
  if(q.method==='OPTIONS')return new Response(null,{status:204,headers:H});
  if(q.method!=='GET'&&q.method!=='HEAD')return new Response('no',{status:405,headers:H});
  const p=decodeURIComponent(new URL(q.url).pathname),n=SIZE[p];if(!n)return new Response('not found',{status:404,headers:H});
  const h={...H,'Content-Type':/\.mp3$/i.test(p)?'audio/mpeg':/\.(m4a|mp4)$/i.test(p)?'audio/mp4':/\.ogg$/i.test(p)?'audio/ogg':'application/octet-stream'};
  let a=0,b=n-1,part=false;const m=/^bytes=(\d*)-(\d*)$/.exec(q.headers.get('Range')||'');
  if(m&&(m[1]||m[2])){part=true;if(m[1]){a=+m[1];if(m[2])b=Math.min(b,+m[2])}else a=Math.max(0,n-m[2]);
    if(a>b||a>=n)return new Response(null,{status:416,headers:{...h,'Content-Range':'bytes */'+n}})}
  const len=b-a+1;h['Content-Length']=String(len);if(part)h['Content-Range']='bytes '+a+'-'+b+'/'+n;const st=part?206:200;
  if(q.method==='HEAD')return new Response(null,{status:st,headers:h});
  const r=await env.ASSETS.fetch(new Request(q.url));if(!r.ok)return new Response('not found',{status:404,headers:H});
  if(len===n){const{readable,writable}=new FixedLengthStream(n);r.body.pipeTo(writable).catch(()=>{});return new Response(readable,{status:st,headers:h})}
  return new Response((await r.arrayBuffer()).slice(a,b+1),{status:st,headers:h})}};
JS
cat > wrangler.jsonc <<'J'
{"name":"the-last-verse-music","main":"_cf_worker.js","compatibility_date":"2026-11-18","assets":{"directory":".","binding":"ASSETS","run_worker_first":["/music/*"]}}
J
printf '.git\n.github\nREADME.md\nwrangler.jsonc\n_cf_worker.js\nnode_modules\n' > .assetsignore
echo "music site ready"
