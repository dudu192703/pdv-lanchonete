let loggedIn=false,products=[],cart={},variantCart=[],payment='Dinheiro';
const $=id=>document.getElementById(id),money=n=>(n/100).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
async function api(path,method='GET',body){const r=await fetch('/api/'+path,{method,credentials:'same-origin',headers:{'X-PDV-Request':'1','Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});const j=await r.json();if(!r.ok)throw Error(j.detail||'Erro na operação');return j}
const imageUrls=new Map(),imageRequests=new Map();
const variantCache=new Map();
async function cachedVariants(id){
 const cached=variantCache.get(id);
 if(cached&&Date.now()-cached.at<60000)return cached.data;
 const data=await api('products/'+id+'/variants');
 variantCache.set(id,{at:Date.now(),data});
 return data;
}
async function loadImage(id){
 if(imageUrls.has(id))return imageUrls.get(id);
 if(imageRequests.has(id))return imageRequests.get(id);
 const request=(async()=>{
  const r=await fetch('/api/products/'+id+'/image',{credentials:'same-origin'});
  if(!r.ok)throw Error('HTTP '+r.status);
  const blob=await r.blob();
  if(!blob.size)throw Error('Imagem vazia');
  const url=URL.createObjectURL(blob);
  imageUrls.set(id,url);
  return url;
 })();
 imageRequests.set(id,request);
 try{return await request}
 finally{imageRequests.delete(id)}
}
function showImage(p,parent){
 if(!p.image){
  const placeholder=document.createElement('div');placeholder.className='placeholder';
  placeholder.textContent='🍔';parent.append(placeholder);return;
 }
 const img=document.createElement('img');img.alt=p.name;img.dataset.product=p.id;
 img.loading='lazy';img.decoding='async';
 img.onerror=()=>{img.onerror=null;img.removeAttribute('src');img.alt='Foto indisponível: '+p.name};
 parent.append(img);
 if(imageUrls.has(p.id)){img.src=imageUrls.get(p.id);return}
 loadImage(p.id).then(url=>{if(img.isConnected)img.src=url})
  .catch(e=>console.warn('Imagem indisponível para produto '+p.id,e));
}
function renderInventory(items=products){
 const root=$('inventory');root.replaceChildren();
 for(const p of items){
   const row=document.createElement('div');row.className='stock-row';
   const label=document.createElement('span');label.textContent=p.name;
   const current=document.createElement('strong');current.textContent=p.stock+' un.';
   if(p.stock===0)current.className='out-of-stock';
   const input=document.createElement('input');input.type='number';input.min='0';input.step='1';input.value=p.stock;input.setAttribute('aria-label','Quantidade de '+p.name);
   const save=document.createElement('button');save.textContent='Salvar';
   save.onclick=async()=>{
     const quantity=Number(input.value);
     if(!Number.isSafeInteger(quantity)||quantity<0){alert('Informe uma quantidade inteira válida.');return}
     save.disabled=true;
     try{await api('products/'+p.id+'/stock','PUT',{quantity});await refresh()}
     catch(e){alert(e.message);save.disabled=false}
   };
   row.append(label,current,input,save);root.append(row);
 }
}
async function refreshInventory(){
 try{
   const items=await api('inventory');
   renderInventory(items);
   $('inventoryError').textContent=items.length?'':'Nenhum produto cadastrado.';
 }catch(e){$('inventoryError').textContent='Erro ao carregar estoque: '+e.message}
}
function renderRegistered(){
  const el=$('registered');el.replaceChildren();
  for(const p of products){
    const row=document.createElement('div');row.className='registered-item';
    if(p.image){const img=document.createElement('img');img.dataset.product=p.id;img.alt=p.name;if(imageUrls.has(p.id))img.src=imageUrls.get(p.id);row.append(img)}
    const name=document.createElement('span');name.textContent=p.name+' — '+money(p.price);
    const change=document.createElement('button');change.textContent='📷 Alterar foto';
    change.onclick=()=>{const input=document.createElement('input');input.type='file';input.accept='image/jpeg,image/png,image/webp';input.onchange=async()=>{if(input.files[0])await sendImage(p.id,input.files[0])};input.click()};
    const editPrice=document.createElement('button');editPrice.textContent='✏️ Alterar preço';
    editPrice.onclick=async()=>{
      const value=prompt('Novo preço de '+p.name+' (em reais):',(p.price/100).toFixed(2).replace('.',','));
      if(value===null)return;
      editPrice.disabled=true;
      try{await api('products/'+p.id+'/price','PUT',{price:value});await refresh();if(activeTab!==null){const tab=(await api('tabs')).find(t=>t.id===activeTab);if(tab)await showTab(tab.id,tab.customer)}}
      catch(e){alert('Não foi possível alterar o preço: '+e.message)}
      finally{editPrice.disabled=false}
    };
    const editName=document.createElement('button');editName.textContent='✏️ Alterar nome';
    editName.onclick=async()=>{
      const value=prompt('Novo nome do produto:',p.name);
      if(value===null)return;
      try{await api('products/'+p.id+'/name','PUT',{name:value});await refresh()}
      catch(e){alert(e.message)}
    };
    const remove=document.createElement('button');remove.textContent='🗑️ Excluir produto';remove.className='danger';
    remove.onclick=async()=>{
      if(!confirm('Excluir '+p.name+' do cadastro? O histórico de vendas será preservado.'))return;
      try{await api('products/'+p.id,'DELETE');delete cart[p.id];await refresh();await loadTabs()}
      catch(e){alert(e.message)}
    };
    const variants=document.createElement('button');variants.textContent='➕ Adicionar variedade';variants.onclick=()=>manageVariants(p);
    row.append(name,change,editPrice,editName,variants,remove);el.append(row);
  }
}
async function sendImage(id,file){
  if(file.size>4_000_000)throw Error('A foto deve ter no máximo 4 MB.');
  const data=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onerror=()=>reject(Error('Não foi possível ler a imagem.'));reader.onload=()=>resolve(reader.result.split(',')[1]);reader.readAsDataURL(file)});
  await api('products/'+id+'/image','PUT',{data});
  // A nova foto recebe uma URL nova; nao revoga a antiga enquanto outras
  // imagens ainda podem estar exibindo ela.
  imageUrls.delete(id);
  imageRequests.delete(id);
  await refresh();
}
async function refresh(){try{const data=await api('state');loggedIn=true;$('login').textContent='Sair';products=data.products;$('status').textContent=data.session?'● Caixa aberto #'+data.session.id+' • Saldo em dinheiro: '+money(data.session.balance):'● Caixa fechado';render();renderRegistered();await refreshInventory()}catch(e){loggedIn=false;$('login').textContent='Entrar';$('status').textContent=e.message}}
function render(){const q=$('search').value.toLowerCase();$('products').replaceChildren();for(const p of products.filter(p=>p.name.toLowerCase().includes(q))){const b=document.createElement('button');b.className='product';if(p.stock===0)b.classList.add('sold-out');const n=document.createElement('span');n.textContent=p.name;const v=document.createElement('strong');v.textContent=money(p.price);const stock=document.createElement('small');stock.textContent=p.stock>0?'Estoque: '+p.stock:'Sem estoque';const info=document.createElement('div');info.className='pinfo';info.append(n,v,stock);showImage(p,b);b.append(info);b.onclick=async()=>{try{const choices=await chooseProductVariants(p.id);if(choices===null)return;const used=(cart[p.id]||0)+variantCart.filter(v=>v.product_id===p.id).length;if(used>=p.stock){alert('Estoque insuficiente para '+p.name);return}if(Object.keys(choices).length){const groups=await cachedVariants(p.id);const label=groups.map(g=>g.name+': '+g.options.find(o=>o.id===choices[String(g.id)]).name).join(' | ');variantCart.push({product_id:p.id,choices,label})}else cart[p.id]=(cart[p.id]||0)+1;render()}catch(e){alert(e.message)}};$('products').append(b)}$('cart').replaceChildren();let total=0;for(const [id,qty] of Object.entries(cart)){const p=products.find(p=>p.id==id);if(!p)continue;total+=p.price*qty;const row=document.createElement('div');row.className='item';const name=document.createElement('span');name.textContent=p.name+' • '+money(p.price*qty);const minus=document.createElement('button');minus.textContent='−';minus.onclick=()=>{if(--cart[id]<=0)delete cart[id];render()};const count=document.createElement('b');count.textContent=qty;const plus=document.createElement('button');plus.textContent='+';plus.onclick=()=>{if(cart[id]>=p.stock){alert('Estoque insuficiente para '+p.name);return}cart[id]++;render()};row.append(name,minus,count,plus);$('cart').append(row)}for(const [index,v] of variantCart.entries()){const p=products.find(p=>p.id===v.product_id);if(!p)continue;total+=p.price;const row=document.createElement('div');row.className='item';const name=document.createElement('span');name.textContent=p.name+' ('+v.label+') — '+money(p.price);const remove=document.createElement('button');remove.textContent='−';remove.onclick=()=>{variantCart.splice(index,1);render()};row.append(name,remove);$('cart').append(row)}$('total').textContent=money(total)}
async function act(path,body){try{await api(path,'POST',body);await refresh()}catch(e){alert(e.message)}}
$('login').onclick=async()=>{
 if(loggedIn){try{await api('logout','POST');loggedIn=false;products=[];cart={};variantCart=[];$('login').textContent='Entrar';render();renderRegistered();renderInventory();$('status').textContent='Sessão encerrada.'}catch(e){alert(e.message)}return}
 const password=prompt('Digite sua senha do PDV:');if(password===null)return;
 try{await api('login','POST',{password});await refresh()}catch(e){alert(e.message)}
};
$('search').oninput=render;$('clear').onclick=()=>{cart={};variantCart=[];render()};
document.querySelectorAll('[data-pay]').forEach(b=>b.onclick=()=>{payment=b.dataset.pay;document.querySelectorAll('[data-pay]').forEach(x=>x.classList.toggle('chosen',x===b))});
$('finish').onclick=async()=>{if(!Object.keys(cart).length&&!variantCart.length)return alert('Adicione produtos.');const btn=$('finish');if(btn.disabled)return;btn.disabled=true;try{const s=await api('sales','POST',{cart,payment,variants:variantCart.map(v=>({product_id:v.product_id,choices:v.choices}))});cart={};variantCart=[];await refresh();window.dispatchEvent(new CustomEvent('pdv-payment',{detail:'Venda #'+s.id+' registrada'}));$('status').textContent='✓ Venda #'+s.id+' registrada com sucesso!'}catch(e){alert(e.message)}finally{btn.disabled=false}};
$('productForm').onsubmit=async e=>{
 e.preventDefault();const form=e.target;const f=new FormData(form);const button=form.querySelector('button');button.disabled=true;
 try{
   const before=new Set(products.map(p=>p.id));
   await api('products','POST',{name:f.get('name'),price:f.get('price')});
   await refresh();
   const created=products.find(p=>!before.has(p.id));
   const file=f.get('image');
   if(created&&file&&file.size)await sendImage(created.id,file);
   form.reset();alert('Produto cadastrado!');
 }catch(err){alert('Não foi possível concluir: '+err.message)}
 finally{button.disabled=false}
};
function askAmount(title){return prompt(title+' — valor em reais (ex.: 10,50):')}
$('open').onclick=()=>{const amount=askAmount('Abertura');if(amount!==null)act('open',{amount})};
$('close').onclick=()=>{const amount=askAmount('Dinheiro contado no fechamento');if(amount!==null&&confirm('Confirmar fechamento?'))act('close',{amount})};
async function movement(kind){const amount=askAmount(kind);if(amount===null)return;const note=prompt('Motivo:');if(note!==null)await act('movement',{kind,amount,note})}
$('withdraw').onclick=()=>movement('Sangria');$('supply').onclick=()=>movement('Suprimento');
document.querySelectorAll('[data-tab]').forEach(b=>b.onclick=async()=>{document.querySelectorAll('[data-tab]').forEach(x=>x.classList.toggle('selected',x===b));document.querySelectorAll('.page').forEach(x=>x.classList.toggle('active',x.id===b.dataset.tab));if(b.dataset.tab==='estoque')await refreshInventory();if(b.dataset.tab==='custos')await loadCosts();if(b.dataset.tab==='organizacao')await loadWaiterOrganization();if(b.dataset.tab==='vendas')await loadSales();if(b.dataset.tab==='comandas')await loadTabs();if(b.dataset.tab==='configuracoes'){await loadPrinterSettings();await loadEstablishment()}});refresh();

const selectedSalesProducts=new Set();
let salesAllProducts=true;
function renderSalesProductChoices(){
 const root=$('salesProductChoices');root.replaceChildren();
 $('salesAll').checked=salesAllProducts;
 for(const p of products){
  const label=document.createElement('label');
  const check=document.createElement('input');check.type='checkbox';check.value=p.id;
  check.checked=!salesAllProducts&&selectedSalesProducts.has(p.id);
  check.disabled=salesAllProducts;
  check.onchange=()=>{if(check.checked)selectedSalesProducts.add(p.id);else selectedSalesProducts.delete(p.id)};
  label.append(check,document.createTextNode(' '+p.name));root.append(label);
 }
}
$('salesAll').onchange=e=>{
 salesAllProducts=e.target.checked;
 if(!salesAllProducts&&selectedSalesProducts.size===0)for(const p of products)selectedSalesProducts.add(p.id);
 renderSalesProductChoices();
};
function salesFilterParams(){
 const params=new URLSearchParams(),date=$('salesDate').value;
 if(date)params.set('date',date);
 if(!salesAllProducts){
  if(!selectedSalesProducts.size)throw Error('Selecione pelo menos um produto.');
  for(const id of selectedSalesProducts)params.append('product_ids',id);
 }
 return params;
}
async function loadSales(){
 try{
  renderSalesProductChoices();
  const date=$('salesDate').value;
  const rows=await api('history'+(date?'?date='+encodeURIComponent(date):''));
  const root=$('history');root.replaceChildren();
  if(!rows.length)root.textContent='Nenhuma venda encontrada para este período.';
  for(const sale of rows){
   const detail=document.createElement('details');detail.className='sale-detail';
   const head=document.createElement('summary');
   head.textContent='#'+sale.id+' • '+sale.created+' • '+sale.payment+' • '+money(sale.total);
   const content=document.createElement('div');content.className='sale-lines';
   detail.append(head,content);
   detail.addEventListener('toggle',async()=>{
    if(!detail.open||detail.dataset.loaded)return;
    content.textContent='Carregando...';
    try{
     const items=await api('sales/'+sale.id+'/items');
     content.replaceChildren();
     for(const item of items){
      const line=document.createElement('div');
      line.textContent=item.quantity+'× '+item.name+' — '+money(item.quantity*item.price);
      content.append(line);
     }
     if(!items.length)content.textContent='Nenhum item encontrado.';
     detail.dataset.loaded='1';
    }catch(e){content.textContent='Erro: '+e.message}
   });
   const wrapper=document.createElement('div');wrapper.className='sale-row';
   const remove=document.createElement('button');remove.className='danger';remove.textContent='🗑️ Excluir';remove.title='Cancelar venda e devolver estoque';
   remove.onclick=async()=>{
    if(!confirm('Cancelar a venda #'+sale.id+'? Os produtos voltarão ao estoque e ela sairá dos relatórios.'))return;
    remove.disabled=true;
    try{await api('sales/'+sale.id,'DELETE');await refresh();await loadSales();await loadSalesSummary();$('status').textContent='Venda #'+sale.id+' cancelada. Estoque devolvido.'}
    catch(e){alert('Não foi possível cancelar: '+e.message);remove.disabled=false}
   };
   wrapper.append(detail,remove);root.append(wrapper);
  }
 }catch(e){$('history').textContent='Erro ao carregar vendas: '+e.message}
}
async function salesSummaryRows(){
 const params=salesFilterParams();
 return api('sales-summary'+(params.size?'?'+params.toString():''));
}
async function loadSalesSummary(){
 const root=$('salesSummary');root.textContent='Buscando...';
 try{
  const rows=await salesSummaryRows();
  root.replaceChildren();
  let qty=0,total=0;
  for(const p of rows){
   qty+=p.quantity;total+=p.total;
   const row=document.createElement('div');row.className='summary-line';
   row.textContent=p.name+' — '+p.quantity+' unidade(s) • '+money(p.total);
   root.append(row);
  }
  const foot=document.createElement('strong');foot.textContent='Total: '+qty+' unidade(s) • '+money(total);root.append(foot);
 }catch(e){root.textContent='Erro: '+e.message}
}
$('salesSearch').onclick=async()=>{await loadSales();await loadSalesSummary()};
$('salesPdf').onclick=async()=>{
 const button=$('salesPdf');button.disabled=true;
 try{
  const params=salesFilterParams();
  const response=await fetch('/api/sales-report.pdf?'+params.toString(),{credentials:'same-origin'});
  if(!response.ok){
   let detail='Não foi possível gerar o PDF.';
   try{detail=(await response.json()).detail||detail}catch(_){}
   throw Error(detail);
  }
  const blob=await response.blob(),url=URL.createObjectURL(blob);
  const link=document.createElement('a');link.href=url;link.download='relatorio-vendas'+($('salesDate').value?'-'+$('salesDate').value:'')+'.pdf';
  document.body.append(link);link.click();link.remove();
  setTimeout(()=>URL.revokeObjectURL(url),60000);
 }catch(e){alert('Não foi possível exportar: '+e.message)}
 finally{button.disabled=false}
};

let activeTab=null;
let checkoutTab=null;
async function loadTabs(){
 try{
  const tabs=await api('tabs'),root=$('tabList');root.replaceChildren();
  if(!tabs.length)root.textContent='Nenhuma comanda aberta no momento.';
  for(const tab of tabs){
   const button=document.createElement('button');
   button.className='tab-row checkout-list-button';
   button.textContent=tab.customer+' • '+money(tab.total)+' • Conferir e fechar';
   button.onclick=()=>closeTab(tab.id,tab.customer);
   root.append(button);
  }
  const forecast=document.createElement('div');
  forecast.style.cssText='margin-top:16px;padding:14px;border-top:1px solid #405364;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap';
  const forecastLabel=document.createElement('strong');forecastLabel.textContent='Valor previsto de vendas para receber';
  const forecastValue=document.createElement('strong');forecastValue.style.cssText='font-size:1.4rem;color:#34d399';forecastValue.textContent='Carregando…';
  forecast.append(forecastLabel,forecastValue);root.append(forecast);
  const dailyRows=[];
  for(const [label,color] of [['Valor de vendas já recebido','#34d399'],['Valor total de vendas do dia','#ffffff']]){
   const row=document.createElement('div');row.style.cssText='padding:14px;border-top:1px solid #405364;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap';
   const name=document.createElement('strong');name.textContent=label;
   const value=document.createElement('strong');value.style.cssText='font-size:1.4rem;color:'+color;value.textContent='Carregando…';row.append(name,value);root.append(row);dailyRows.push(value);
  }
  try{const daily=await api('tabs/daily-summary');forecastValue.textContent=money(daily.pending);dailyRows[0].textContent=money(daily.received);dailyRows[1].textContent=money(daily.total)}
  catch(e){for(const value of [forecastValue,...dailyRows])value.textContent='Indisponível';}

  if(!tabs.some(t=>t.id===activeTab)){$('tabDetail').replaceChildren();activeTab=null}
 }catch(e){$('tabList').textContent=e.message}
}
$('tabForm').onsubmit=async e=>{
 e.preventDefault();const name=$('customerName').value.trim();if(!name)return;
 try{const tab=await api('tabs','POST',{customer:name});$('customerName').value='';await loadTabs();await showTab(tab.id,name)}catch(err){alert(err.message)}
};
async function showTab(id,customer){
 activeTab=id;$('tabCheckout').hidden=true;checkoutTab=null;const root=$('tabDetail');root.replaceChildren();
 const heading=document.createElement('h3');heading.textContent='Comanda de '+customer;
 const lines=document.createElement('div');lines.className='tab-lines';
 const productsBox=document.createElement('div');productsBox.className='tab-products';
 root.append(heading,lines,productsBox);
 async function reload(){
  const items=await api('tabs/'+id);
  lines.replaceChildren();
  let total=0;
  for(const item of items){
   const row=document.createElement('div');row.className='tab-item-line';
   const label=document.createElement('span');label.textContent=item.quantity+'× '+item.name+' — '+money(item.price*item.quantity);
   const remove=document.createElement('button');remove.textContent='✕';remove.className='danger';remove.title='Retirar uma unidade ainda não enviada';remove.disabled=item.quantity<=item.sent_quantity;
   remove.onclick=async()=>{remove.disabled=true;try{await api('tabs/'+id+'/items/'+item.product_id,'DELETE');await reload();await loadTabs()}catch(e){alert(e.message);remove.disabled=false}};
   if(item.sent_quantity){const sent=document.createElement('small');sent.textContent=' • '+item.sent_quantity+' enviada(s)';label.append(sent)}
   row.append(label,remove);total+=item.price*item.quantity;lines.append(row);
  }
  const summary=document.createElement('strong');summary.textContent='Total: '+money(total);lines.append(summary);
 }
 try{await reload()}catch(e){lines.textContent=e.message}
 for(const p of products){
  const b=document.createElement('button');b.className='tab-product';showImage(p,b);const info=document.createElement('span');info.className='tab-product-info';const name=document.createElement('span');name.textContent=p.name;const price=document.createElement('strong');price.textContent=money(p.price);info.append(name,price);b.append(info);
  b.onclick=async()=>{b.disabled=true;try{await api('tabs/'+id+'/items','POST',{product_id:p.id});await reload();await loadTabs()}catch(e){alert(e.message)}finally{b.disabled=false}};
  productsBox.append(b);
 }
}
async function closeTab(id,customer){
 try{
  const items=await api('tabs/'+id);
  if(!items.length){$('tabCheckout').hidden=true;checkoutTab=null;return alert('Comanda sem produtos.');}
  checkoutTab=id;
  const total=items.reduce((n,i)=>n+i.price*i.quantity,0);
  const root=$('tabCheckout');root.replaceChildren();root.hidden=false;
  const heading=document.createElement('h3');heading.textContent='Conferir conta — '+customer;
  const summary=document.createElement('div');summary.className='tab-checkout-lines';
  for(const item of items){
   const row=document.createElement('div');row.className='checkout-item-row';
   const text=document.createElement('span');text.textContent=item.quantity+'× '+item.name+(item.choices?' ('+item.choices+')':'')+' — '+money(item.price*item.quantity);
   const remove=document.createElement('button');remove.type='button';remove.className='danger checkout-remove-one';remove.textContent='✕';remove.title='Retirar apenas 1 unidade';remove.setAttribute('aria-label','Retirar uma unidade de '+item.name);
   remove.onclick=async()=>{
    if(checkoutTab!==id||remove.disabled)return;
    remove.disabled=true;
    try{
     const path=item.variant_id!==null?'tabs/'+id+'/checkout-variants/'+item.variant_id:'tabs/'+id+'/checkout-items/'+item.product_id;
     await api(path,'DELETE');
     await loadTabs();
     await closeTab(id,customer);
    }catch(e){alert('Erro ao retirar produto: '+e.message);remove.disabled=false}
   };
   row.append(text,remove);summary.append(row);
  }
  const sum=document.createElement('strong');sum.textContent='Total: '+money(total);
  const label=document.createElement('h4');label.textContent='Forma de pagamento (após conferir a conta)';
  const methods=document.createElement('div');methods.className='tab-payments';
  const submit=document.createElement('button');submit.className='finish';submit.textContent='✓ FINALIZAR PAGAMENTO';
  const cancel=document.createElement('button');cancel.textContent='Voltar para comanda';
  const printBill=document.createElement('button');printBill.className='print-bill';
  printBill.textContent='🖨 Imprimir comanda para o cliente';
  printBill.onclick=async()=>{
   if(printBill.disabled||checkoutTab!==id)return;
   printBill.disabled=true;
   try{
    await api('tabs/'+id+'/print-bill','POST',{});
    alert('Conta enviada para a impressora configurada. A comanda continua aberta.');
   }catch(e){alert('Erro ao imprimir conta: '+e.message)}
   finally{printBill.disabled=false}
  };
  let discount=0;
  const discountButton=document.createElement('button');discountButton.type='button';discountButton.textContent='Dar desconto';
  discountButton.onclick=()=>{
   const d=document.createElement('dialog');const h=document.createElement('h3');h.textContent='Dar desconto';const type=document.createElement('select');type.add(new Option('Valor fixo (R$)','fixed'));type.add(new Option('Porcentagem (%)','percent'));const amount=document.createElement('input');amount.type='number';amount.min='0';amount.step='0.01';amount.placeholder='Informe o desconto';const preview=document.createElement('p');const apply=document.createElement('button');apply.textContent='Aplicar';const back=document.createElement('button');back.textContent='Cancelar';
   function update(){const v=Number(amount.value);const n=Math.round(type.value==='fixed'?v*100:total*v/100);apply.disabled=amount.value===''||!Number.isFinite(v)||v<0||n>total||(type.value==='percent'&&v>100);preview.textContent=apply.disabled?'Informe um desconto válido.':'Total a pagar: '+money(total-n);return n}amount.oninput=type.onchange=update;apply.onclick=()=>{discount=update();sum.textContent='Total: '+money(total-discount)+' • Desconto: '+money(discount);d.close()};back.onclick=()=>d.close();d.onclose=()=>d.remove();d.append(h,type,amount,preview,apply,back);document.body.append(d);update();d.showModal();
  };
  let chosen='Dinheiro';
  for(const method of ['Dinheiro','Pix','Débito','Crédito']){
   const btn=document.createElement('button');btn.textContent=method;btn.className=method===chosen?'chosen':'';
   btn.onclick=()=>{chosen=method;methods.querySelectorAll('button').forEach(b=>b.classList.toggle('chosen',b===btn))};
   methods.append(btn);
  }
  cancel.onclick=()=>{root.hidden=true;checkoutTab=null};
  submit.onclick=async()=>{
   if(submit.disabled||checkoutTab!==id)return;
   submit.disabled=true;
   try{
    const result=await api('tabs/'+id+'/close','POST',{payment:chosen,discount,expected_total:total});
    root.hidden=true;checkoutTab=null;
    await refresh();await loadTabs();
    $('status').textContent='✓ Comanda de '+customer+' fechada • Venda #'+result.id+' • '+money(result.total);

   }catch(e){alert(e.message)}finally{submit.disabled=false}
  };
  root.append(heading,summary,sum,discountButton,label,methods,printBill,submit,cancel);
  root.scrollIntoView({behavior:'smooth',block:'start'});
 }catch(e){alert(e.message)}
}

async function loadPrinterSettings(){
 const select=$('kitchenPrinter'),status=$('printerStatus');
 status.textContent='Buscando impressoras instaladas no computador do PDV...';
 try{
  const data=await api('settings/printers');
  select.replaceChildren(new Option('Selecione uma impressora',''));
  for(const name of data.printers)select.add(new Option(name,name));
  select.value=data.selected||'';
  status.textContent=data.printers.length
   ?(data.selected?'Impressora salva: '+data.selected:'Escolha uma impressora e clique em Salvar.')
   :'Nenhuma impressora encontrada. Instale a impressora no Windows e atualize a lista.';
 }catch(e){status.textContent='Erro ao buscar impressoras: '+e.message}
}
$('printerRefresh').onclick=loadPrinterSettings;
$('printQueue').onclick=async()=>{
 const button=$('printQueue'),root=$('printQueueList');
 root.hidden=false;
 root.textContent='Consultando fila de impressão...';
 button.disabled=true;
 try{
  const data=await api('settings/print-queue');
  root.textContent=data.jobs.length+' impressão(ões) pendente(s).';
  for(const job of data.jobs){
   const item=document.createElement('details');
   const title=document.createElement('summary');
   title.textContent='Impressão #'+job.id+' — Comanda #'+job.tab_id+(job.print_error?' — Falha':' — Pendente');
   const content=document.createElement('pre');
   content.style.whiteSpace='pre-wrap';
   content.textContent=job.content+(job.print_error?'\nErro: '+job.print_error:'');
   item.append(title,content);root.append(item);
  }
 }catch(e){root.textContent='Erro ao consultar fila: '+e.message}
 finally{button.disabled=false}
};
$('printQueueClear').onclick=async()=>{
 if(!confirm('Limpar todas as impressões pendentes? Elas serão marcadas como processadas sem imprimir. Vendas e estoque não serão alterados.'))return;
 const button=$('printQueueClear'),listButton=$('printQueue'),root=$('printQueueList');
 button.disabled=true;listButton.disabled=true;
 root.hidden=false;
 root.textContent='Limpando fila...';
 try{
  const data=await api('settings/print-queue/clear','POST');
  alert(data.cleared+' impressão(ões) removida(s) da fila.');
  await listButton.onclick();
 }catch(e){root.textContent='Erro ao limpar fila: '+e.message}
 finally{button.disabled=false;listButton.disabled=false}
};
$('printerSave').onclick=async()=>{
 const button=$('printerSave'),name=$('kitchenPrinter').value;
 if(!name)return alert('Selecione uma impressora.');
 button.disabled=true;
 try{
  await api('settings/printers','PUT',{printer:name});
  $('printerStatus').textContent='✓ Impressora da cozinha salva: '+name+'. Os próximos pedidos serão enviados para ela.';
 }catch(e){$('printerStatus').textContent='Erro ao salvar: '+e.message}
 finally{button.disabled=false}
};

async function manageVariants(p){
 const overlay=document.createElement('div');overlay.className='variant-overlay';
 const panel=document.createElement('section');panel.className='variant-panel';panel.setAttribute('role','dialog');panel.setAttribute('aria-modal','true');panel.setAttribute('aria-label','Variedades de '+p.name);
 const header=document.createElement('div');header.className='variant-header';
 const picture=document.createElement('div');picture.className='variant-photo';
 if(p.image){const img=document.createElement('img');img.src='/api/products/'+p.id+'/image';img.alt=p.name;picture.append(img)}
 else picture.textContent='📦';
 const heading=document.createElement('div');heading.className='variant-heading';
 const title=document.createElement('h2');title.textContent=p.name;
 const price=document.createElement('strong');price.textContent=money(p.price)+' • Todas as variedades sem custo adicional';
 heading.append(title,price);
 const close=document.createElement('button');close.type='button';close.textContent='✕ Fechar';close.className='variant-close';
 header.append(picture,heading,close);
 const status=document.createElement('p');status.className='variant-status';status.setAttribute('role','status');
 const groupsBox=document.createElement('div');groupsBox.className='variant-groups';
 const newGroup=document.createElement('form');newGroup.className='variant-form variant-new-group';
 const groupInput=document.createElement('input');groupInput.placeholder='Ex.: Sabor do gin';groupInput.maxLength=80;groupInput.required=true;groupInput.setAttribute('aria-label','Nome do novo grupo');
 const groupButton=document.createElement('button');groupButton.textContent='＋ Adicionar grupo';groupButton.type='submit';
 newGroup.append(groupInput,groupButton);
 panel.append(header,status,groupsBox,newGroup);overlay.append(panel);document.body.append(overlay);
 const previousFocus=document.activeElement;
 function dismiss(){document.removeEventListener('keydown',onKey);overlay.remove();previousFocus?.focus()}
 function onKey(e){if(e.key==='Escape')dismiss();if(e.key==='Tab'){const controls=[...panel.querySelectorAll('button,input')].filter(el=>!el.disabled);const first=controls[0],last=controls[controls.length-1];if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus()}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus()}}}
 document.addEventListener('keydown',onKey);close.onclick=dismiss;overlay.onclick=e=>{if(e.target===overlay)dismiss()};
 let busy=false;
 async function run(task){
  if(busy)return;busy=true;status.textContent='Salvando...';
  try{await task();await reload();status.textContent='Alteração salva com sucesso.'}
  catch(e){status.textContent='Erro: '+e.message}
  finally{busy=false}
 }
 async function reload(){
  const groups=await api('products/'+p.id+'/variants');groupsBox.replaceChildren();
  if(!groups.length){const empty=document.createElement('p');empty.className='hint';empty.textContent='Nenhuma variedade cadastrada. Crie seu primeiro grupo abaixo.';groupsBox.append(empty)}
  for(const group of groups){
   const card=document.createElement('section');card.className='variant-group';
   const top=document.createElement('div');top.className='variant-group-top';
   const label=document.createElement('h3');label.textContent=group.name;
   const deleteGroup=document.createElement('button');deleteGroup.type='button';deleteGroup.className='danger';deleteGroup.textContent='Excluir grupo';
   deleteGroup.onclick=()=>{if(confirm('Excluir o grupo '+group.name+' e todas as opções?'))run(()=>api('variants/'+group.id,'DELETE'))};
   top.append(label,deleteGroup);card.append(top);
   const list=document.createElement('div');list.className='variant-options';
   for(const option of group.options){
    const item=document.createElement('div');item.className='variant-option';
    const name=document.createElement('span');name.textContent=option.name;
    const remove=document.createElement('button');remove.type='button';remove.className='danger';remove.textContent='✕';remove.title='Excluir '+option.name;remove.setAttribute('aria-label','Excluir '+option.name);
    remove.onclick=()=>{if(confirm('Excluir '+option.name+'?'))run(()=>api('variant-options/'+option.id,'DELETE'))};
    item.append(name,remove);list.append(item)
   }
   if(!group.options.length){const empty=document.createElement('p');empty.className='hint';empty.textContent='Nenhuma opção cadastrada.';list.append(empty)}
   card.append(list);
   const form=document.createElement('form');form.className='variant-form';
   const input=document.createElement('input');input.placeholder='Novo sabor ou opção';input.maxLength=80;input.required=true;input.setAttribute('aria-label','Nova opção de '+group.name);
   const add=document.createElement('button');add.type='submit';add.textContent='＋ Adicionar opção';
   form.append(input,add);
   form.onsubmit=e=>{e.preventDefault();const name=input.value.trim();if(name)run(()=>api('variants/'+group.id+'/options','POST',{name}))};
   card.append(form);groupsBox.append(card)
  }
 }
 newGroup.onsubmit=e=>{e.preventDefault();const name=groupInput.value.trim();if(name)run(()=>api('products/'+p.id+'/variants','POST',{name}))};
 close.focus();
 try{await reload()}catch(e){status.textContent='Erro ao carregar variedades: '+e.message}
}
async function chooseProductVariants(productId){
 const groups=await cachedVariants(productId),choices={};
 for(const group of groups){
  if(!group.options.length)throw Error('Cadastre opções para '+group.name);
  const n=prompt(group.name+'\\n'+group.options.map((o,i)=>(i+1)+' - '+o.name).join('\\n')+'\\nNúmero da opção:');
  if(n===null)return null;
  const i=Number(n)-1;
  if(!Number.isInteger(i)||!group.options[i])throw Error('Opção inválida.');
  choices[String(group.id)]=group.options[i].id;
 }
 return choices;
}

async function loadEstablishment(){
 const status=$('establishmentStatus');
 try{
  const data=await api('establishment');
  $('establishmentName').value=data.name;
  const preview=$('establishmentLogoPreview');
  preview.hidden=!data.logo;
  if(data.logo)preview.src='/api/establishment/logo?t='+Date.now();
  $('establishmentLogoRemove').disabled=!data.logo;
  const header=$('establishmentHeader');
  header.replaceChildren();
  if(data.logo){const img=document.createElement('img');img.src='/api/establishment/logo?t='+Date.now();img.alt='Logo';img.className='establishment-header-logo';header.append(img)}
  const title=document.createElement('span');title.textContent=data.name;header.append(title);
  status.textContent='';
 }catch(e){status.textContent='Erro ao carregar estabelecimento: '+e.message}
}
$('establishmentForm').onsubmit=async e=>{
 e.preventDefault();const button=e.currentTarget.querySelector('button');button.disabled=true;
 try{await api('settings/establishment','PUT',{name:$('establishmentName').value.trim()});await loadEstablishment();$('establishmentStatus').textContent='Nome salvo com sucesso.'}
 catch(err){$('establishmentStatus').textContent=err.message}finally{button.disabled=false}
};
$('establishmentLogoFile').onchange=async e=>{
 const file=e.target.files[0];if(!file)return;
 try{
  if(file.size>4000000)throw Error('A logo deve ter no máximo 4 MB.');
  const data=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onerror=()=>reject(Error('Erro ao ler a logo.'));reader.onload=()=>resolve(reader.result.split(',')[1]);reader.readAsDataURL(file)});
  await api('settings/establishment/logo','PUT',{data});await loadEstablishment();$('establishmentStatus').textContent='Logo salva com sucesso.';
 }catch(err){$('establishmentStatus').textContent=err.message}finally{e.target.value=''}
};
$('establishmentLogoRemove').onclick=async()=>{
 if(!confirm('Remover a logo do estabelecimento?'))return;
 try{await api('settings/establishment/logo','DELETE');await loadEstablishment();$('establishmentStatus').textContent='Logo removida.'}
 catch(err){$('establishmentStatus').textContent=err.message}
};
loadEstablishment();

async function loadCosts(){
 const root=$('costList');root.replaceChildren();
 try{
  const items=await api('costs');
  $('costSummary').textContent=items.length+' produtos cadastrados';
  for(const p of items){
   const row=document.createElement('div');row.className='cost-row';row.dataset.costName=p.name.toLocaleLowerCase('pt-BR');
   const name=document.createElement('strong');name.textContent=p.name;
   const sale=document.createElement('span');sale.textContent='Venda: '+money(p.price);
   const input=document.createElement('input');input.type='number';input.min='0';input.step='0.01';input.placeholder='Custo em R$';input.value=p.cost===null?'':(p.cost/100).toFixed(2);
   const profit=document.createElement('span');profit.className='cost-profit';
   function show(){profit.textContent=p.cost===null?'Custo não informado':'Lucro bruto: '+money(p.price-p.cost)}
   show();
   const save=document.createElement('button');save.textContent='Salvar';
   save.onclick=async()=>{
    if(input.value.trim()===''||Number(input.value)<0)return alert('Informe o custo.');
    save.disabled=true;
    try{const result=await api('products/'+p.id+'/cost','PUT',{cost:input.value});p.cost=result.cost;show();$('costStatus').textContent='Custo salvo: '+p.name}
    catch(e){$('costStatus').textContent=e.message}
    finally{save.disabled=false}
   };
   row.append(name,sale,input,profit,save);root.append(row);
  }
 }catch(e){$('costStatus').textContent=e.message}
}

$('costSearch').oninput=()=>{const q=$('costSearch').value.toLocaleLowerCase('pt-BR');document.querySelectorAll('.cost-row').forEach(row=>{row.hidden=!row.dataset.costName.includes(q)})};

let waiterCategories=[];
async function loadWaiterOrganization(){
 try{
  waiterCategories=await api('waiter/categories');
  const state=await api('state');products=state.products;
  renderWaiterOrganization();
  $('categoryStatus').textContent='';
 }catch(e){$('categoryStatus').textContent='Erro ao carregar: '+e.message}
}
function renderWaiterOrganization(){
 const categories=$('categoryList');categories.replaceChildren();
 for(const c of waiterCategories){
  const row=document.createElement('div');row.className='category-row';
  const name=document.createElement('strong');name.textContent=c.name;
  const count=document.createElement('span');count.textContent=products.filter(p=>p.category_id===c.id).length+' produto(s)';
  const remove=document.createElement('button');remove.className='danger';remove.textContent='Excluir';
  remove.onclick=async()=>{
   if(!confirm('Excluir a categoria '+c.name+'? Os produtos voltarão para Sem categoria.'))return;
   remove.disabled=true;
   try{await api('waiter/categories/'+c.id,'DELETE');await loadWaiterOrganization()}
   catch(e){$('categoryStatus').textContent=e.message;remove.disabled=false}
  };
  row.append(name,count,remove);categories.append(row);
 }
 if(!waiterCategories.length)categories.textContent='Nenhuma categoria criada ainda.';
 const list=$('categoryProducts');list.replaceChildren();
 const query=$('categorySearch').value.trim().toLocaleLowerCase('pt-BR');
 for(const p of products.filter(p=>p.name.toLocaleLowerCase('pt-BR').includes(query))){
  const row=document.createElement('div');row.className='category-row';
  const name=document.createElement('span');name.textContent=p.name;
  const select=document.createElement('select');select.setAttribute('aria-label','Categoria de '+p.name);
  select.add(new Option('Sem categoria',''));
  for(const c of waiterCategories)select.add(new Option(c.name,String(c.id)));
  select.value=p.category_id===null?'':String(p.category_id);
  select.onchange=async()=>{
   select.disabled=true;
   try{await api('products/'+p.id+'/waiter-category','PUT',{category_id:select.value?Number(select.value):null});p.category_id=select.value?Number(select.value):null;renderWaiterOrganization();$('categoryStatus').textContent='✓ Categoria salva para '+p.name}
   catch(e){$('categoryStatus').textContent=e.message;select.disabled=false}
  };
  row.append(name,select);list.append(row);
 }
}
$('categoryForm').onsubmit=async e=>{
 e.preventDefault();const name=$('categoryName').value.trim();if(!name)return;
 const button=e.target.querySelector('button');button.disabled=true;
 try{await api('waiter/categories','POST',{name});$('categoryName').value='';await loadWaiterOrganization()}
 catch(e){$('categoryStatus').textContent=e.message}
 finally{button.disabled=false}
};
$('categorySearch').oninput=renderWaiterOrganization;


// Migração completa do PDV entre computador e hospedagem.
$('transferDownload').onclick=async()=>{
 const btn=$('transferDownload'),status=$('transferStatus');btn.disabled=true;status.textContent='Preparando backup completo...';
 try{
  const response=await fetch('/api/settings/transfer/export',{credentials:'same-origin'});
  if(!response.ok)throw Error('Falha ao baixar backup (HTTP '+response.status+').');
  const blob=await response.blob(),url=URL.createObjectURL(blob);
  const link=document.createElement('a');link.href=url;link.download='backup-pdv-'+new Date().toISOString().slice(0,10)+'.zip';
  document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);
  status.textContent='Backup baixado. Guarde o ZIP em local seguro.';
 }catch(e){status.textContent=e.message}finally{btn.disabled=false}
};
$('transferFile').onchange=async e=>{
 const file=e.target.files?.[0],status=$('transferStatus');if(!file)return;
 if(!file.name.toLowerCase().endsWith('.zip')){status.textContent='Selecione um arquivo ZIP do PDV.';e.target.value='';return}
 if(!confirm('ATENÇÃO: os dados atuais deste servidor serão substituídos pelo backup selecionado. Faça isso com o caixa e os garçons sem usar o sistema. Deseja continuar?')){e.target.value='';return}
 e.target.disabled=true;status.textContent='Importando dados e criando cópia de segurança do servidor...';
 try{
  const response=await fetch('/api/settings/transfer/import',{method:'POST',credentials:'same-origin',headers:{'X-PDV-Request':'1','Content-Type':'application/zip'},body:file});
  const result=await response.json();
  if(!response.ok)throw Error(result.detail||'Falha na importação');
  status.textContent='Importação concluída! Reinicie o servidor antes de usar o PDV. Backup anterior: '+result.safety_backup;
  alert('Dados importados! Reinicie o servidor e atualize a página antes de voltar a usar o PDV.');
 }catch(err){status.textContent='Erro na importação: '+err.message}
 finally{e.target.disabled=false;e.target.value=''}
};

async function refreshKitchenAlerts(){
 if(!loggedIn)return;
 try{
  const result=await api('settings/kitchen-alerts');
  const alerts=result.alerts||[];
  const box=$('kitchenAlert'),clear=$('kitchenAlertClear');
  box.hidden=!alerts.length;clear.hidden=!alerts.length;
  if(alerts.length)box.textContent='⚠ FALHA NA IMPRESSORA DA COZINHA — '+alerts.length+' aviso(s). Último pedido: comanda #'+alerts[0].tab_id+'. '+(alerts[0].error.includes('Selecione')?'Impressora não cadastrada.':alerts[0].error)+'. O pedido foi registrado, mas NÃO foi impresso.';
 }catch(e){console.warn('Não foi possível consultar avisos da impressora',e)}
}
$('kitchenAlertClear').onclick=async()=>{
 if(!confirm('Reconhecer e limpar os avisos da impressora? Os pedidos continuam registrados.'))return;
 try{await api('settings/kitchen-alerts','DELETE');await refreshKitchenAlerts()}catch(e){alert(e.message)}
};
setInterval(refreshKitchenAlerts,15000);
setTimeout(refreshKitchenAlerts,1000);

/* Relógio e central de avisos do operador. */
(()=>{
 const header=document.querySelector('header'),settings=$('configuracoes');
 const zoneKey='pdv.timezone';let zone='America/Sao_Paulo';
 try{const saved=localStorage.getItem(zoneKey);if(saved){new Intl.DateTimeFormat('pt-BR',{timeZone:saved});zone=saved}}catch(e){}
 const clock=document.createElement('time');clock.style.cssText='white-space:nowrap;font-weight:bold;text-align:center;font-variant-numeric:tabular-nums';
 const bell=document.createElement('button');bell.type='button';bell.textContent='🔔';bell.setAttribute('aria-label','Notificações');bell.setAttribute('aria-expanded','false');
 const panel=document.createElement('section');panel.hidden=true;panel.style.cssText='position:fixed;top:70px;right:12px;width:min(360px,90vw);max-height:65vh;overflow:auto;background:#182634;color:#f4f7fa;border:1px solid #405364;border-radius:10px;padding:14px;z-index:1000;box-shadow:0 8px 24px #0008';
 const heading=document.createElement('h3');heading.textContent='Notificações';const list=document.createElement('div');panel.append(heading,list);document.body.append(panel);
 header.insertBefore(clock,$('login'));header.insertBefore(bell,$('login'));
 const title=document.createElement('h3');title.textContent='Fuso horário';const select=document.createElement('select');select.setAttribute('aria-label','Fuso horário do relógio');
 for(const [id,label] of [['America/Sao_Paulo','Brasília'],['America/Manaus','Manaus'],['America/Rio_Branco','Acre'],['America/Noronha','Fernando de Noronha'],['UTC','UTC']])select.add(new Option(label,id));
 select.value=zone;const save=document.createElement('button');save.type='button';save.textContent='Salvar fuso horário';const note=document.createElement('p');note.className='hint';note.textContent='Ajusta o relógio neste navegador.';
 settings.append(document.createElement('hr'),title,select,save,note);
 function tick(){clock.textContent=new Intl.DateTimeFormat('pt-BR',{timeZone:zone,dateStyle:'short',timeStyle:'medium'}).format(new Date())}
 save.onclick=()=>{zone=select.value;try{localStorage.setItem(zoneKey,zone);note.textContent='Fuso horário salvo neste navegador.'}catch(e){note.textContent='Fuso aplicado, mas não foi possível salvar.'}tick()};tick();setInterval(tick,1000);
 let notices=[],unread=0,previous=null,closedCursor=null,seenAlerts=new Set(),busy=false;
 function render(){bell.textContent='🔔'+(unread?' '+unread:'');list.replaceChildren();if(!notices.length)list.textContent='Nenhuma notificação nova.';for(const n of notices){const row=document.createElement('p');row.textContent=n;list.append(row)}}
 function notify(message){notices.unshift(new Intl.DateTimeFormat('pt-BR',{timeZone:zone,timeStyle:'short'}).format(new Date())+' — '+message);notices=notices.slice(0,50);if(panel.hidden)unread++;render()}
 bell.onclick=()=>{panel.hidden=!panel.hidden;bell.setAttribute('aria-expanded',String(!panel.hidden));if(!panel.hidden){unread=0;render()}};
 async function poll(){if(!loggedIn){previous=null;closedCursor=null;seenAlerts.clear();notices=[];unread=0;panel.hidden=true;bell.setAttribute('aria-expanded','false');render();return}if(busy)return;busy=true;try{
 const tabs=await api('tabs');if(!loggedIn)return;const next=new Map(tabs.map(t=>[t.id,t]));
 if(previous){for(const [id,t] of next)if(!previous.has(id))notify('Nova comanda: '+t.customer);}
 previous=next;
 const closed=await api('closed-tab-notices'+(closedCursor===null?'':'?after='+closedCursor));if(!loggedIn)return;closedCursor=closed.cursor;for(const sale of closed.items)notify('Comanda paga: '+sale.customer+' • '+money(sale.total)+' • '+sale.payment);
 if($('comandas').classList.contains('active'))await loadTabs();
 const result=await api('settings/kitchen-alerts');if(!loggedIn)return;const current=new Set();for(const a of result.alerts||[]){const key=JSON.stringify(a);current.add(key);if(!seenAlerts.has(key))notify('Falha de impressão na comanda #'+a.tab_id)}seenAlerts=current;
 }catch(e){console.warn('Central de notificações:',e)}finally{busy=false}}
 window.addEventListener('pdv-payment',e=>{if(loggedIn)notify(e.detail)});render();setInterval(poll,15000);setTimeout(poll,1500);
})();
