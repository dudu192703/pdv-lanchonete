const $=id=>document.getElementById(id);
const money=n=>(n/100).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
let products=[],tabs=[],active=null,items=[],busy=false,categories=[];
const variantCache=new Map();
async function cachedVariants(id){
 const cached=variantCache.get(id);
 if(cached&&Date.now()-cached.at<60000)return cached.data;
 const data=await api('products/'+id+'/variants');
 variantCache.set(id,{at:Date.now(),data});
 return data;
}
async function api(path,method='GET',body){
 const r=await fetch('/api/'+path,{method,credentials:'same-origin',headers:{'X-PDV-Request':'1','Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
 const j=await r.json().catch(()=>({}));if(!r.ok)throw Error(j.detail||'Erro '+r.status);return j;
}
function message(s){$('message').textContent=s}
function pendingCount(){return items.reduce((n,i)=>n+Math.max(0,i.quantity-i.sent_quantity),0)}
function switchWarning(){return active!==null&&pendingCount()>0&&!confirm('Atenção! Existem '+pendingCount()+' pedido(s) pendente(s) de envio à cozinha nesta comanda. Deseja trocar mesmo assim?')}
async function initialize(){
 try{[products,categories]=await Promise.all([api('waiter/products'),api('waiter/categories')]);$('loginPanel').hidden=true;$('workspace').hidden=false;await loadTabs();message('')}
 catch(e){$('loginPanel').hidden=false;$('workspace').hidden=true;message(e.message)}
}
$('loginForm').onsubmit=async e=>{e.preventDefault();try{await api('waiter/login','POST',{password:$('password').value});$('password').value='';await initialize()}catch(err){message(err.message)}};
$('logout').onclick=async()=>{if(switchWarning())return;try{await api('waiter/logout','POST',{})}catch(e){}active=null;items=[];$('workspace').hidden=true;$('loginPanel').hidden=false};
async function loadTabs(){
 tabs=await api('tabs');const root=$('tabs');root.replaceChildren();
 for(const tab of tabs){
  const row=document.createElement('div');row.className='tab'+(tab.id===active?' active':'');
  const btn=document.createElement('button');btn.textContent=tab.customer+' • '+money(tab.total);
  btn.onclick=()=>selectTab(tab.id);
  row.append(btn);root.append(row);
 }
 if(active!==null&&!tabs.some(t=>t.id===active)){active=null;items=[];$('detail').hidden=true}
}
async function selectTab(id){
 if(busy||id===active)return;
 if(switchWarning())return;
 active=id;items=[];await renderTab();await loadTabs();
}
async function renderTab(){
 if(active===null)return;
 const id=active,tab=tabs.find(t=>t.id===id);
 $('detail').hidden=false;$('heading').textContent='Comanda de '+(tab?.customer||'#'+id);
 try{items=await api('tabs/'+id)}catch(e){message(e.message);return}
 if(active!==id)return;
 const sent=$('sent'),pending=$('pending');sent.replaceChildren();pending.replaceChildren();
 let total=0;
 for(const item of items){
  total+=item.price*item.quantity;
  if(item.sent_quantity){const line=document.createElement('div');line.className='line';line.textContent=item.sent_quantity+'× '+item.name+(item.choices?' ('+item.choices+')':'')+' — '+money(item.sent_quantity*item.price);sent.append(line)}
  const qty=item.quantity-item.sent_quantity;
  if(qty>0){
   const line=document.createElement('div');line.className='line';
   const label=document.createElement('span');label.textContent=qty+'× '+item.name+(item.choices?' ('+item.choices+')':'')+' — '+money(qty*item.price);
   const remove=document.createElement('button');remove.textContent='Retirar 1';remove.onclick=async()=>{
    remove.disabled=true;try{await api(item.variant_id?'tabs/'+id+'/variant-items/'+item.variant_id:'tabs/'+id+'/items/'+item.product_id,'DELETE');await renderTab();await loadTabs()}catch(e){message(e.message);remove.disabled=false}
   };line.append(label,remove);pending.append(line);
  }
 }
 if(!sent.children.length)sent.textContent='Nenhum pedido enviado.';
 if(!pending.children.length)pending.textContent='Nenhum pedido pendente.';
 $('total').textContent='Total da comanda: '+money(total);
 $('send').disabled=!pendingCount();
 $('waiterClose').disabled=!items.length||busy;
 renderProducts();
}
let selectedCategory=null;
function renderProducts(){
 const root=$('products');root.replaceChildren();
 const query=$('search').value.trim().toLocaleLowerCase('pt-BR');
 const filtered=products.filter(p=>p.name.toLocaleLowerCase('pt-BR').includes(query));
 const groups=[...categories.map(c=>({id:c.id,name:c.name})),{id:null,name:'Sem categoria'}]
  .map(g=>({...g,items:filtered.filter(p=>(p.category_id??null)===g.id)}))
  .filter(g=>g.items.length);
 if(!filtered.length){root.textContent='Nenhum produto encontrado.';return}
 if(!query){
  if(selectedCategory===null||!groups.some(g=>(g.id===null?'uncategorized':String(g.id))===selectedCategory)){
   selectedCategory=groups[0]?.id===null?'uncategorized':String(groups[0]?.id);
  }
  const nav=document.createElement('div');nav.className='category-tabs';nav.setAttribute('role','group');nav.setAttribute('aria-label','Categorias de produtos');
  for(const group of groups){
   const key=group.id===null?'uncategorized':String(group.id);
   const btn=document.createElement('button');btn.type='button';btn.className='category-tab'+(selectedCategory===key?' selected':'');
   btn.textContent=group.name+' ('+group.items.length+')';btn.setAttribute('aria-pressed',String(selectedCategory===key));
   btn.onclick=()=>{selectedCategory=key;renderProducts()};
   nav.append(btn);
  }
  root.append(nav);
 }
 const shown=query?groups:groups.filter(g=>(g.id===null?'uncategorized':String(g.id))===selectedCategory);
 for(const group of shown){
  const section=document.createElement('section');section.className='waiter-category';
  const heading=document.createElement('h4');heading.textContent=group.name+' ('+group.items.length+')';
  const grid=document.createElement('div');grid.className='waiter-category-grid';
  section.append(heading,grid);
  for(const p of group.items){
   const btn=document.createElement('button');btn.type='button';btn.className='product';btn.disabled=p.stock===0;
   if(p.image){const img=document.createElement('img');img.alt=p.name;img.loading='lazy';img.src='/api/products/'+p.id+'/image';btn.append(img)}
   const name=document.createElement('strong');name.textContent=p.name;
   const price=document.createElement('span');price.textContent=money(p.price)+(p.stock===0?' • Sem estoque':'');
   btn.append(name,price);
   btn.onclick=async()=>{const id=active,scrollY=window.scrollY;btn.disabled=true;try{const choices=await chooseVariants(p.id);if(choices===null)return;await api('tabs/'+id+'/items','POST',{product_id:p.id,choices});await renderTab();loadTabs().catch(e=>message(e.message));window.scrollTo({top:scrollY,behavior:'instant'})}catch(e){message(e.message)}finally{btn.disabled=false}};
   grid.append(btn);
  }
  root.append(section);
 }
 if(!shown.length){selectedCategory=null;renderProducts()}
}
$('search').oninput=renderProducts;
let creatingTab=false;
$('newForm').onsubmit=async e=>{
 e.preventDefault();
 if(creatingTab||switchWarning())return;
 const customer=$('customer').value.trim();if(!customer)return;
 const button=$('newForm').querySelector('button[type="submit"],button');
 creatingTab=true;button.disabled=true;button.textContent='Criando...';message('Criando comanda, aguarde...');
 const requestId=(globalThis.crypto&&crypto.randomUUID)?crypto.randomUUID():String(Date.now())+'-'+Math.random().toString(36).slice(2);
 try{
  const result=await api('tabs','POST',{customer,request_id:requestId});
  $('customer').value='';active=result.id;items=[];
  $('detail').hidden=false;$('heading').textContent='Comanda de '+customer;
  await Promise.all([loadTabs(),renderTab()]);
  message('Comanda criada com sucesso.');
 }catch(err){message('Não foi possível criar a comanda: '+err.message)}
 finally{creatingTab=false;button.disabled=false;button.textContent='Criar comanda'}
};
$('send').onclick=async()=>{
 if(active===null||!pendingCount())return;
 const id=active;$('send').disabled=true;busy=true;
 try{const result=await api('tabs/'+id+'/kitchen','POST',{});message(result.items+' unidade(s) registrada(s) para a cozinha.'+(result.printed===false?' ATENÇÃO: impressora com falha; avise a cozinha!':' Impressão solicitada.'));await renderTab();await loadTabs()}
 catch(e){message('Falha no envio: '+e.message)}finally{busy=false;$('send').disabled=!pendingCount()}
};
window.addEventListener('beforeunload',e=>{if(pendingCount()>0){e.preventDefault();e.returnValue=''}});
initialize();
async function chooseVariants(productId){
 const groups=await cachedVariants(productId);
 if(!groups.length)return {};
 for(const group of groups){
  if(!group.options.length)throw Error('A variedade "'+group.name+'" não possui opções cadastradas.');
 }
 return new Promise(resolve=>{
  const overlay=document.createElement('div');overlay.className='choice-overlay';
  // Estilos essenciais aplicados diretamente: popup flutuante mesmo com CSS antigo em cache.
  Object.assign(overlay.style,{position:'fixed',inset:'0',width:'100%',height:'100%',zIndex:'2147483647',display:'flex',alignItems:'center',justifyContent:'center',padding:'12px',background:'rgba(0,0,0,.75)',boxSizing:'border-box',overflow:'hidden'});
  const previousOverflow=document.body.style.overflow;
  document.body.style.overflow='hidden';
  const dialog=document.createElement('section');dialog.className='choice-dialog';
  Object.assign(dialog.style,{position:'relative',margin:'auto',width:'min(460px,100%)',maxHeight:'calc(100% - 20px)',overflowY:'auto',background:'#172838',border:'1px solid #516a7e',borderRadius:'16px',padding:'18px',boxSizing:'border-box'});
  dialog.setAttribute('role','dialog');dialog.setAttribute('aria-modal','true');dialog.setAttribute('aria-label','Escolher variedades');
  const top=document.createElement('div');top.className='choice-top';
  const title=document.createElement('h2');title.textContent='Escolha as variedades';
  const cancel=document.createElement('button');cancel.type='button';cancel.className='choice-cancel';cancel.textContent='✕ Cancelar';
  top.append(title,cancel);
  const progress=document.createElement('p');progress.className='choice-progress';
  const groupName=document.createElement('h3');groupName.className='choice-group-name';
  const buttons=document.createElement('div');buttons.className='choice-options';
  const footer=document.createElement('div');footer.className='choice-footer';
  const back=document.createElement('button');back.type='button';back.textContent='← Voltar';
  footer.append(back);
  dialog.append(top,progress,groupName,buttons,footer);overlay.append(dialog);document.body.append(overlay);
  const focusBefore=document.activeElement;
  const selected={};let step=0,done=false;
  function finish(result){
   if(done)return;done=true;document.removeEventListener('keydown',onKey);overlay.remove();document.body.style.overflow=previousOverflow;if(focusBefore?.isConnected)focusBefore.focus({preventScroll:true});resolve(result);
  }
  function onKey(event){
   if(event.key==='Escape'){event.preventDefault();finish(null)}
   if(event.key==='Tab'){
    const focusable=[...dialog.querySelectorAll('button:not(:disabled)')];
    if(!focusable.length)return;
    if(event.shiftKey&&document.activeElement===focusable[0]){event.preventDefault();focusable[focusable.length-1].focus()}
    else if(!event.shiftKey&&document.activeElement===focusable[focusable.length-1]){event.preventDefault();focusable[0].focus()}
   }
  }
  document.addEventListener('keydown',onKey);
  cancel.onclick=()=>finish(null);
  overlay.onclick=event=>{if(event.target===overlay)finish(null)};
  back.onclick=()=>{if(step>0){step--;renderStep()}};
  function renderStep(){
   const group=groups[step];
   progress.textContent='Etapa '+(step+1)+' de '+groups.length;
   groupName.textContent=group.name;
   back.hidden=step===0;buttons.replaceChildren();
   for(const option of group.options){
    const button=document.createElement('button');button.type='button';button.className='choice-option';
    button.textContent=option.name;
    button.onclick=()=>{
     selected[String(group.id)]=option.id;
     if(step===groups.length-1){finish({...selected});return}
     step++;renderStep();
    };
    buttons.append(button);
   }
   (buttons.querySelector('button')||cancel).focus({preventScroll:true});
  }
  renderStep();
 });
}

async function loadWaiterBrand(){
 try{const r=await fetch('/api/establishment',{credentials:'same-origin'});if(!r.ok)return;const brand=await r.json();$('waiterBrandName').textContent=brand.name}catch(e){}
}
loadWaiterBrand();

$('waiterClose').onclick=async()=>{
 if(busy||active===null)return;
 const id=active,customer=tabs.find(t=>t.id===id)?.customer||'#'+id;
 busy=true;const button=$('waiterClose');button.disabled=true;
 try{
  const fresh=await api('tabs/'+id);if(!fresh.length)throw Error('Comanda sem produtos.');
  const total=fresh.reduce((n,i)=>n+i.price*i.quantity,0);
  const dialog=document.createElement('dialog');dialog.style.cssText='width:min(420px,90vw);max-height:85vh;overflow:auto;background:#172838;color:white;border:1px solid #516a7e;border-radius:12px;padding:18px';
  const heading=document.createElement('h2');heading.textContent='Fechar comanda — '+customer;dialog.append(heading);
  for(const i of fresh){const line=document.createElement('p');line.textContent=i.quantity+'× '+i.name+(i.choices?' ('+i.choices+')':'')+' — '+money(i.price*i.quantity);dialog.append(line)}
  const sum=document.createElement('h3');sum.textContent='Total: '+money(total);dialog.append(sum);
  const label=document.createElement('label');label.textContent='Forma de pagamento';const select=document.createElement('select');select.add(new Option('Selecione',''));for(const [name,value] of [['Dinheiro','Dinheiro'],['Pix','Pix'],['Cartão de débito','Débito'],['Cartão de crédito','Crédito']])select.add(new Option(name,value));label.append(select);dialog.append(label);
  const confirmButton=document.createElement('button');confirmButton.textContent='Confirmar pagamento';confirmButton.className='primary';confirmButton.disabled=true;select.onchange=()=>confirmButton.disabled=!select.value;
  const cancel=document.createElement('button');cancel.textContent='Voltar';dialog.append(confirmButton,cancel);document.body.append(dialog);
  const payment=await new Promise(resolve=>{dialog.addEventListener('close',()=>{const value=dialog.returnValue;dialog.remove();resolve(value)},{once:true});cancel.onclick=()=>dialog.close('');confirmButton.onclick=()=>dialog.close(select.value);dialog.showModal()});
  if(!payment)return;
  if(active!==id)throw Error('A comanda selecionada mudou.');
  const result=await api('tabs/'+id+'/close','POST',{payment,expected_total:total});active=null;items=[];$('detail').hidden=true;await loadTabs();message('Pagamento registrado: '+money(result.total)+' • '+payment);
 }catch(e){message(e.message)}finally{busy=false;button.disabled=!items.length}
};
