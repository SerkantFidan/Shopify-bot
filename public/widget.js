(function () {
  const API_URL = window.SHOPIFY_BOT_URL || 'https://your-bot-domain.com/api/chat';
  const btn = document.createElement('button');
  btn.innerText = 'Chat with us';
  Object.assign(btn.style, { position: 'fixed', bottom: '20px', right: '20px', zIndex: '9999', padding: '12px 18px', borderRadius: '24px', border: 'none', backgroundColor: '#111', color: '#fff', cursor: 'pointer', fontWeight: '600' });
  const box = document.createElement('div');
  Object.assign(box.style, { display: 'none', position: 'fixed', bottom: '75px', right: '20px', width: '320px', height: '400px', backgroundColor: '#fff', border: '1px solid #ddd', borderRadius: '12px', zIndex: '9999', flexDirection: 'column', overflow: 'hidden', boxShadow: '0 8px 24px rgba(0,0,0,0.15)' });
  box.innerHTML = `<div style="background:#111;color:#fff;padding:12px;font-weight:bold;">Store Assistant</div><div id="bot-msgs" style="flex:1;padding:12px;overflow-y:auto;font-size:14px;"></div><form id="bot-form" style="display:flex;border-top:1px solid #eee;"><input id="bot-input" type="text" placeholder="Ask about products..." style="flex:1;border:none;padding:10px;outline:none;" required /><button type="submit" style="background:#111;color:#fff;border:none;padding:0 14px;cursor:pointer;">Send</button></form>`;
  document.body.appendChild(btn);
  document.body.appendChild(box);
  btn.onclick = () => { box.style.display = box.style.display === 'none' ? 'flex' : 'none'; };
  box.querySelector('#bot-form').onsubmit = async (e) => {
    e.preventDefault();
    const input = box.querySelector('#bot-input');
    const msgs = box.querySelector('#bot-msgs');
    const text = input.value.trim();
    if (!text) return;
    msgs.innerHTML += `<div style="margin-bottom:8px;text-align:right;"><b>You:</b> ${text}</div>`;
    input.value = '';
    const res = await fetch(API_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: text }) });
    const data = await res.json();
    msgs.innerHTML += `<div style="margin-bottom:8px;"><b>Bot:</b> ${data.reply}</div>`;
    msgs.scrollTop = msgs.scrollHeight;
  };
})();
