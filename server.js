// MailHub — 多厂商邮件聚合客户端（IMAP 收 / SMTP 发）
require('dns').setDefaultResultOrder('ipv4first');
// 强制所有 DNS 解析只返回 IPv4
var _dns = require('dns');
var _origLookup = _dns.lookup;
_dns.lookup = function (hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  if (typeof options === 'number') { options = { family: options }; }
  options = options || {};
  options.family = 4;
  return _origLookup.call(this, hostname, options, callback);
};

const express = require('express');
const nodemailer = require('nodemailer');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const db = require('./store.js');

const app = express();
app.use(express.json());
app.use(express.static(require('path').join(__dirname, 'public'), { etag: false, lastModified: false, setHeaders: function(res) { res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate'); } }));

// 厂商预设
var PROVIDERS = {
  qq: { name: 'QQ 邮箱', imap: 'imap.qq.com', imap_port: 993, smtp: 'smtp.qq.com', smtp_port: 465, note: '需开启 IMAP 并生成授权码' },
  '163': { name: '网易 163', imap: 'imap.163.com', imap_port: 993, smtp: 'smtp.163.com', smtp_port: 465, note: '需开启 IMAP 并使用授权密码' },
  '126': { name: '网易 126', imap: 'imap.126.com', imap_port: 993, smtp: 'smtp.126.com', smtp_port: 465, note: '同 163' },
  gmail: { name: 'Gmail', imap: 'imap.gmail.com', imap_port: 993, smtp: 'smtp.gmail.com', smtp_port: 465, note: '需应用专用密码' },
  outlook: { name: 'Outlook', imap: 'outlook.office365.com', imap_port: 993, smtp: 'smtp.office365.com', smtp_port: 587, note: '可能需应用密码' },
  yahoo: { name: 'Yahoo', imap: 'imap.mail.yahoo.com', imap_port: 993, smtp: 'smtp.mail.yahoo.com', smtp_port: 465, note: '需应用密码' },
  icloud: { name: 'iCloud', imap: 'imap.mail.me.com', imap_port: 993, smtp: 'smtp.mail.me.com', smtp_port: 587, note: '需应用专用密码' },
  sina: { name: '新浪邮箱', imap: 'imap.sina.com', imap_port: 993, smtp: 'smtp.sina.com', smtp_port: 465, note: '' },
  aliyun: { name: '阿里企业邮', imap: 'imap.qiye.aliyun.com', imap_port: 993, smtp: 'smtp.qiye.aliyun.com', smtp_port: 465, note: '' },
  tencent_ex: { name: '腾讯企业邮', imap: 'imap.exmail.qq.com', imap_port: 993, smtp: 'smtp.exmail.qq.com', smtp_port: 465, note: '' },
  custom: { name: '自定义', imap: '', imap_port: 993, smtp: '', smtp_port: 587, note: '手动填写' },
};
app.get('/api/providers', function(req, res) { res.json(PROVIDERS); });

// 当前版本（浏览器版更新检查用）
app.get('/api/version', function(req, res) { res.json({ version: require('./package.json').version }); });

// 帐号
app.get('/api/accounts', function(req, res) {
  res.json(db.accounts.all().map(function(a) {
    var st = idleStates[a.id] || {};
    return { id: a.id, email: a.email, provider: a.provider, imap_host: a.imap_host, smtp_host: a.smtp_host, created_at: a.created_at, auth_error: !!st.authError };
  }));
});
app.post('/api/accounts', function(req, res) {
  var b = req.body;
  var p = PROVIDERS[b.provider] || PROVIDERS.custom;
  var ih = b.imap_host || p.imap, ip = b.imap_port || p.imap_port;
  var sh = b.smtp_host || p.smtp, sp = b.smtp_port || p.smtp_port;
  if (!b.email || !b.password) return res.status(400).json({ error: 'email/password 必填' });
  if (db.accounts.getByEmail(b.email)) return res.status(400).json({ error: '该邮箱已添加' });
  var nid = db.accounts.insert({ email: b.email, provider: b.provider, imap_host: ih, imap_port: ip, imap_tls: 1, smtp_host: sh, smtp_port: sp, smtp_tls: sp === 587 ? 0 : 1, user: b.email, pass: b.password, created_at: Math.floor(Date.now() / 1000) });
  res.json({ id: nid });
});
app.delete('/api/accounts/:id', function(req, res) {
  db.accounts.del(req.params.id);
  res.json({ ok: true });
});

// IMAP 客户端（强制 IPv4）
function getClient(acc) {
  var client = new ImapFlow({
    host: acc.imap_host, port: acc.imap_port,
    secure: !!acc.imap_tls,
    auth: { user: acc.user, pass: acc.pass },
    logger: false,
    tls: { rejectUnauthorized: false },
    socketTimeout: 120000,
    greetingTimeout: 30000,
    family: 4,
    // IDLE 每 60 秒 DONE/重挂一轮: 腾讯等服务器 IDLE 推送不可靠（新邮件不触发 EXISTS），
    // 靠每轮重挂时的服务器状态同步兜底，单连接内最多 60 秒延迟，不增加登录次数
    maxIdleTime: 60000,
  });
  // 关键: imapflow 会在部分路径异步 emit('error')（如 socket timeout），
  // Node 的 EventEmitter 无监听器时会让整个进程崩溃——必须吞掉，交给 watcher 重连
  client.on('error', function(e) {
    console.log('[' + acc.email + '] IMAP 连接错误(已忽略,自动重连): ' + String(e && e.message || e).slice(0, 80));
  });
  return client;
}

// ---------- 文件夹发现与映射 ----------
// 逻辑：优先 RFC 6154 special-use 属性；不支持时按文件夹名启发式匹配
function heuristicFolderKey(path) {
  var p = path.toLowerCase();
  if (/sent|已发送|已發送/.test(p)) return 'sent';
  if (/trash|已删除|已刪除|deleted|废纸|垃圾箱/.test(p)) return 'trash';
  if (/draft|草稿/.test(p)) return 'drafts';
  if (/junk|spam|垃圾邮件/.test(p)) return 'junk';
  return null;
}
var SPECIAL_USE_MAP = { '\\sent': 'sent', '\\trash': 'trash', '\\drafts': 'drafts', '\\junk': 'junk' };
async function discoverFolders(client, acc) {
  if (acc.folders && acc.folders.sent && acc.folders.trash) return acc.folders; // 已有缓存
  var list = await client.list();
  var folders = { inbox: 'INBOX', sent: null, drafts: null, junk: null, trash: null };
  list.forEach(function(f) {
    if (f.specialUse && SPECIAL_USE_MAP[f.specialUse.toLowerCase()] && !folders[SPECIAL_USE_MAP[f.specialUse.toLowerCase()]]) {
      folders[SPECIAL_USE_MAP[f.specialUse.toLowerCase()]] = f.path;
      return;
    }
    var key = heuristicFolderKey(f.path || '');
    if (key && !folders[key] && f.path !== 'INBOX') folders[key] = f.path;
  });
  acc.folders = folders;
  db.accounts.setFolders(acc.id, folders);
  console.log('[' + acc.email + '] 文件夹映射: ' + JSON.stringify(folders));
  return folders;
}
function imapPathOf(acc, key) {
  if (key === 'inbox') return 'INBOX';
  return (acc.folders && acc.folders[key]) || null;
}

// ---------- 邮件正文处理 ----------
function replaceRemoteImages(html) {
  return html.replace(/<img[^>]*src=["']https?:\/\/[^"']*["'][^>]*>/gi, function(match) {
    var altM = match.match(/alt=["']([^"']*)["']/i);
    return '<span style="display:inline-block;background:#eee;color:#999;padding:2px 8px;border-radius:3px;font-size:11px;margin:2px 0">[图片' + (altM ? ': ' + altM[1] : '') + ']</span>';
  });
}
function buildBody(bodyHtml, bodyText) {
  if (bodyHtml) {
    return bodyHtml.replace(/<head([^>]*)>/i, '<head$1><style>body{font:15px/1.7 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;max-width:720px;margin:0 auto;padding:20px;color:#222}img{max-width:100%;height:auto}table{max-width:100%!important}</style>');
  }
  return '<div style="font:15px/1.7 sans-serif;white-space:pre-wrap;max-width:720px;margin:0 auto;padding:20px;color:#222">' + bodyText + '</div>';
}

// ---------- 联系人 ----------
function parseAddr(text) {
  if (!text) return { name: '', email: '' };
  var s = String(text).trim();
  var m = s.match(/^"?([^"<]*?)"?\s*<([^>]+)>$/);
  if (m) return { name: m[1].trim(), email: m[2].trim() };
  return { name: '', email: s };
}
function recordContact(acc, addrText) {
  if (!addrText) return;
  String(addrText).split(/[,;，；]/).forEach(function(part) {
    var p = parseAddr(part);
    if (!p.email || !/.+@.+\..+/.test(p.email)) return;
    if (p.email.toLowerCase() === String(acc.email).toLowerCase()) return;
    db.contacts.touch(acc.id, p.email, p.name);
  });
}

// ---------- 单文件夹拉取 ----------
async function fetchFolderMail(client, acc, folderKey, imapPath, limit, inserted) {
  var lock = await client.getMailboxLock(imapPath);
  var seenSync = [];
  var addedHere = 0;
  try {
    var status = await client.status(imapPath, { messages: true });
    var total = status.messages || 0;
    if (!total) return;
    var start = Math.max(1, total - limit + 1);
    for await (var msg of client.fetch(start + ':*', { uid: true, envelope: true, source: true, flags: true })) {
      var parsed = await simpleParser(msg.source);
      var subject = parsed.subject || '(无主题)';
      var fromAddr = parsed.from ? parsed.from.text : '';
      var toAddr = parsed.to ? parsed.to.text : '';
      var date = parsed.date ? Math.floor(parsed.date.getTime() / 1000) : Math.floor(Date.now() / 1000);
      var bodyHtml = parsed.html || '';
      var bodyText = parsed.text || '';
      if (bodyHtml) bodyHtml = replaceRemoteImages(bodyHtml);
      var body = buildBody(bodyHtml, bodyText);
      var snippet = (bodyText || subject || '').slice(0, 150);
      var serverSeen = msg.flags.has('\\Seen');
      var exist = db.mails.exist(acc.id, folderKey, String(msg.uid));
      if (exist) {
        if (exist.seen && !serverSeen) seenSync.push(String(msg.uid));
        if (!exist.seen && serverSeen) db.mails.markSeen(exist.id);
        inserted.updated++;
      } else {
        db.mails.insert({ account_id: acc.id, uid: String(msg.uid), folder: folderKey, subject: subject, from_addr: fromAddr, to_addr: toAddr, date: date, body: body, snippet: snippet, seen: serverSeen ? 1 : 0 });
        inserted.added++;
        addedHere++;
        if (folderKey === 'inbox') recordContact(acc, fromAddr);
        if (folderKey === 'sent') recordContact(acc, toAddr);
        if (folderKey === 'inbox' && addedHere <= 5) console.log('[' + acc.email + '] 新邮件: ' + subject.slice(0, 40));
      }
    }
    if (seenSync.length) {
      await client.messageFlagsAdd(seenSync, ['\\Seen'], { uid: true });
      console.log('[' + acc.email + '] 已读同步(' + folderKey + '): ' + seenSync.length + ' 封');
    }
  } finally {
    lock.release();
  }
}

function friendlyImapError(e) {
  var msg = String(e && e.message || e);
  if (/AUTHENTICATIONFAILED/i.test(msg) || (e && e.authenticationFailed)) {
    return '登录失败：授权码错误，或触发了服务器登录频率限制（QQ 高频登录会被临时封禁）。请稍后再试，必要时到官方邮箱重新生成授权码';
  }
  if (/timeout|ETIMEDOUT|ECONNREFUSED/i.test(msg)) return '连接超时/失败，请检查网络与 IMAP 服务器配置';
  return msg.slice(0, 200);
}

// ---------- IDLE 长连接监听（imapflow 自动 IDLE + exists 推送事件） ----------
// 说明: 不手动持锁（持锁会阻止 imapflow 的 autoidle 重挂），mailboxOpen 后由库自动维持 IDLE，
// 新邮件到达时触发 'exists' 事件 → 防抖拉取最近 30 封入库
var idleStates = {}; // accId -> { running, failCount, stopped }
function startIdleWatcher(acc) {
  var st = idleStates[acc.id] || (idleStates[acc.id] = { running: false, failCount: 0, stopped: false });
  if (st.running) return;
  st.running = true;
  var ts = function() { return new Date().toLocaleTimeString('zh-CN', { hour12: false }); };
  (async function loop() {
    while (!st.stopped) {
      var client = null;
      var connectedAt = 0;
      try {
        client = getClient(acc);
        var fetchTimer = null;
        client.on('exists', function() {
          clearTimeout(fetchTimer);
          fetchTimer = setTimeout(async function() {
            try {
              var ins = { added: 0, updated: 0 };
              await fetchFolderMail(client, acc, 'inbox', 'INBOX', 30, ins);
              if (ins.added) console.log('[' + acc.email + '] ' + ts() + ' 收到新邮件 ' + ins.added + ' 封');
            } catch (eFetch) { console.log('[' + acc.email + '] 推送拉取失败: ' + String(eFetch.message || eFetch).slice(0, 60)); }
          }, 2000);
        });
        await client.connect();
        connectedAt = Date.now();
        st.failCount = 0;
        st.authError = false;
        console.log('[' + acc.email + '] ' + ts() + ' 长连接监听已启动');
        var ins = { added: 0, updated: 0 };
        await fetchFolderMail(client, acc, 'inbox', 'INBOX', 30, ins);
        // 挂住直到连接关闭（期间 imapflow 自动 IDLE 维持推送）
        await new Promise(function(resolve) { client.once('close', resolve); });
        console.log('[' + acc.email + '] ' + ts() + ' 连接关闭');
      } catch (e) {
        var msg = String(e && e.message || e);
        var isAuth = /AUTHENTICATIONFAILED/i.test(msg) || (e && e.authenticationFailed);
        if (isAuth) st.authError = true;
        st.failCount++;
        var delay = isAuth ? 30 * 60 * 1000 : Math.min(30 * 1000 * Math.pow(2, Math.min(st.failCount, 6)), 10 * 60 * 1000);
        console.log('[' + acc.email + '] ' + ts() + ' 监听断开(' + msg.slice(0, 60) + '), ' + Math.round(delay / 1000) + ' 秒后重连');
        await new Promise(function(r) { setTimeout(r, delay); });
      } finally {
        try { if (client) await client.logout(); } catch(_) {}
        // 自适应重连节奏: 存活过短歇 60s；服务器定期踢连接（如 163 每 ~3.5 分钟）则等价间隔重连，
        // 避免高频登录再次触发限流（QQ 教训）
        var lived = connectedAt ? Date.now() - connectedAt : 0;
        if (lived && lived < 30 * 1000) {
          await new Promise(function(r) { setTimeout(r, 60 * 1000); });
        } else if (lived && lived < 5 * 60 * 1000) {
          await new Promise(function(r) { setTimeout(r, Math.min(lived, 5 * 60 * 1000)); });
        }
      }
    }
  })();
}

// 连接测试
app.post('/api/accounts/:id/test', async function(req, res) {
  var acc = db.accounts.get(req.params.id);
  if (!acc) return res.status(404).json({ error: '帐号不存在' });
  var client = getClient(acc);
  try {
    await client.connect();
    var mb = await client.status('INBOX', { messages: true, unseen: true });
    await client.logout();
    res.json({ ok: true, messages: mb.messages, unseen: mb.unseen });
  } catch (e) {
    try { await client.logout(); } catch(_) {}
    res.status(500).json({ error: String(e.message || e) });
  }
});

// 拉取邮件（INBOX 100 封 + sent/drafts/junk/trash 各 30 封）
app.post('/api/accounts/:id/fetch', async function(req, res) {
  var acc = db.accounts.get(req.params.id);
  if (!acc) return res.status(404).json({ error: '帐号不存在' });
  try {
    var addrs = await new Promise(function(resolve, reject) {
      require('dns').resolve4(acc.imap_host, function(err, a) { if (err) reject(err); else resolve(a); });
    });
    if (addrs && addrs.length) acc.imap_host = addrs[0];
  } catch(e) {}
  var client = getClient(acc);
  var inserted = { added: 0, updated: 0 };
  try {
    await client.connect();
    var folders = await discoverFolders(client, acc);
    await fetchFolderMail(client, acc, 'inbox', folders.inbox, 100, inserted);
    for (var key of ['sent', 'trash', 'junk', 'drafts']) {
      if (folders[key]) {
        try { await fetchFolderMail(client, acc, key, folders[key], 30, inserted); }
        catch (eFolder) { console.log('[' + acc.email + '] ' + key + ' 拉取失败: ' + String(eFolder.message || eFolder).slice(0, 100)); }
      }
    }
    await client.logout();
    console.log('[' + acc.email + '] added=' + inserted.added + ' updated=' + inserted.updated);
    res.json({ ok: true, added: inserted.added, updated: inserted.updated, folders: folders });
  } catch (e) {
    try { await client.logout(); } catch(_) {}
    res.status(500).json({ error: friendlyImapError(e) });
  }
});

// 文件夹列表（含未读数）
app.get('/api/accounts/:id/folders', function(req, res) {
  var acc = db.accounts.get(req.params.id);
  if (!acc) return res.status(404).json({ error: '帐号不存在' });
  var f = acc.folders || {};
  var unseen = db.mails.unseenByFolder(req.params.id);
  var defs = [
    { key: 'inbox',  name: '收件箱',  icon: '📥', imap: f.inbox || 'INBOX' },
    { key: 'outbox', name: '发件箱',  icon: '📤', imap: null },
    { key: 'drafts', name: '草稿箱',  icon: '📝', imap: f.drafts || null },
    { key: 'sent',   name: '已发送',  icon: '📨', imap: f.sent || null },
    { key: 'junk',   name: '垃圾邮件', icon: '⚠️', imap: f.junk || null },
    { key: 'trash',  name: '垃圾箱',  icon: '🗑️', imap: f.trash || null },
  ];
  defs.forEach(function(d) { d.unseen = unseen[d.key] || 0; });
  res.json(defs);
});

// 邮件列表（folder: inbox/outbox 外的本地 key）
app.get('/api/accounts/:id/mails', function(req, res) {
  var folder = req.query.folder || 'inbox';
  var q = req.query.q || '';
  var result = db.mails.list(req.params.id, folder, q, 50, 0);
  res.json(result);
});

// 单封
app.get('/api/mails/:id', function(req, res) {
  var row = db.mails.find(req.params.id);
  if (!row) return res.status(404).json({ error: 'not found' });
  var wasSeen = row.seen;
  if (row.folder !== 'drafts') db.mails.markSeen(row.id);
  res.json(Object.assign({}, row, { seen: wasSeen }));
});
app.post('/api/mails/:id/star', function(req, res) {
  db.mails.toggleStar(req.params.id);
  res.json({ ok: true });
});
app.post('/api/mails/:id/unread', function(req, res) {
  db.mails.markUnread(req.params.id);
  res.json({ ok: true });
});

// 删除（本地缓存移除；在垃圾箱里删除 = 永久移除缓存）
app.delete('/api/mails/:id', function(req, res) {
  db.mails.del(req.params.id);
  res.json({ ok: true });
});

// 移到垃圾箱（IMAP 服务器端移动 + 本地移除，下次拉取会从垃圾箱出现）
app.post('/api/mails/:id/trash', async function(req, res) {
  var row = db.mails.find(req.params.id);
  if (!row) return res.status(404).json({ error: 'not found' });
  var acc = db.accounts.get(row.account_id);
  var folders = acc && acc.folders;
  // 本地草稿 / 未映射到垃圾箱的账号：仅本地删除
  if (row.folder === 'drafts' || !folders || !folders.trash) {
    db.mails.del(row.id);
    return res.json({ ok: true, local: true });
  }
  var client = getClient(acc);
  try {
    await client.connect();
    var srcPath = imapPathOf(acc, row.folder) || 'INBOX';
    var lock = await client.getMailboxLock(srcPath);
    try {
      try {
        await client.messageMove([String(row.uid)], folders.trash, { uid: true });
      } catch (eMove) {
        // MOVE 不支持时 fallback: COPY + DELETE
        await client.messageCopy([String(row.uid)], folders.trash, { uid: true });
        await client.messageDelete([String(row.uid)], { uid: true });
      }
    } finally { lock.release(); }
    await client.logout();
    db.mails.del(row.id);
    res.json({ ok: true });
  } catch (e) {
    try { await client.logout(); } catch(_) {}
    res.status(500).json({ error: String(e.message || e).slice(0, 200) });
  }
});

// 同步 IMAP 已读（folder: 本地 key）
app.post('/api/accounts/:id/markSeen', async function(req, res) {
  var acc = db.accounts.get(req.params.id);
  if (!acc) return res.status(404).json({ error: '帐号不存在' });
  var uid = req.body && req.body.uid;
  if (!uid) return res.status(400).json({ error: 'uid 必填' });
  var folderKey = (req.body && req.body.folder) || 'inbox';
  var imapPath = imapPathOf(acc, folderKey) || 'INBOX';
  var client = getClient(acc);
  client.connect().then(function() {
    return client.mailboxOpen(imapPath);
  }).then(function() {
    return client.messageFlagsAdd([String(uid)], ['\\Seen'], { uid: true });
  }).then(function() {
    return client.logout();
  }).then(function() {
    res.json({ ok: true });
  }).catch(function(e) {
    try { client.logout(); } catch(_) {}
    res.status(500).json({ error: String(e.message || e).slice(0, 200) });
  });
});

// 发送
function buildSentRaw(from, to, subject, html) {
  var boundary = '----MailHub_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
  var text = String(html || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
  var headers = [
    'From: ' + from,
    'To: ' + to,
    'Subject: ' + subject,
    'Date: ' + new Date().toUTCString(),
    'MIME-Version: 1.0',
    'Message-ID: <' + Date.now() + '.mailhub@' + (String(from).split('@')[1] || 'localhost') + '>',
    'Content-Type: multipart/alternative; boundary="' + boundary + '"',
  ].join('\r\n');
  var parts = [
    '--' + boundary,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(text).toString('base64'),
    '--' + boundary,
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(String(html || '')).toString('base64'),
    '--' + boundary + '--',
  ].join('\r\n');
  return Buffer.from(headers + '\r\n\r\n' + parts + '\r\n', 'utf8');
}

app.post('/api/accounts/:id/send', async function(req, res) {
  var acc = db.accounts.get(req.params.id);
  if (!acc) return res.status(404).json({ error: '帐号不存在' });
  var to = req.body.to, subject = req.body.subject, body = req.body.body;
  if (!to || !subject) return res.status(400).json({ error: 'to/subject 必填' });
  var smtpIP = acc.smtp_host;
  try {
    var results = await new Promise(function(resolve, reject) {
      require('dns').resolve4(acc.smtp_host, function(err, a) { if (err) reject(err); else resolve(a); });
    });
    if (results && results.length) smtpIP = results[0];
  } catch(e) {}
  var transporter = nodemailer.createTransport({
    host: smtpIP, port: acc.smtp_port || 465,
    secure: true,
    auth: { user: acc.user, pass: acc.pass },
    tls: { rejectUnauthorized: false, servername: acc.smtp_host },
  });
  try {
    var info = await transporter.sendMail({ from: acc.email, to: to, subject: subject, html: body });
    db.outbox.insert({ account_id: acc.id, to_addr: to, subject: subject, body: body });
    recordContact(acc, to);
    // 异步归档到 IMAP 已发送（不阻塞响应）
    var folders = acc.folders;
    if (folders && folders.sent) {
      var raw = buildSentRaw(acc.email, to, subject, body);
      var c2 = getClient(acc);
      c2.connect().then(function() {
        return c2.getMailboxLock(folders.sent).then(function(lock) {
          return c2.append(folders.sent, raw, ['\\Seen']).finally(function() { lock.release(); });
        });
      }).then(function() { return c2.logout(); }).catch(function(eArchive) {
        try { c2.logout(); } catch(_) {}
        console.log('[' + acc.email + '] 归档已发送失败: ' + String(eArchive.message || eArchive).slice(0, 100));
      });
    }
    res.json({ ok: true, messageId: info.messageId });
  } catch (e) {
    db.outbox.insert({ account_id: acc.id, to_addr: to, subject: subject, body: body, status: 'failed: ' + String(e.message || e).slice(0, 200) });
    res.status(500).json({ error: String(e.message || e) });
  }
});

// 已发送（本地记录）
app.get('/api/accounts/:id/outbox', function(req, res) {
  res.json(db.outbox.list(req.params.id));
});

// 联系人列表（q 过滤；recent = 最近发送过的地址，自动补全用）
app.get('/api/accounts/:id/contacts', function(req, res) {
  var accId = req.params.id;
  var q = (req.query.q || '').toLowerCase();
  var list = db.contacts.all(accId);
  if (q) list = list.filter(function(c) { return c.email.toLowerCase().indexOf(q) >= 0 || (c.name || '').toLowerCase().indexOf(q) >= 0; });
  res.json({ list: list.slice(0, 200), recent: db.contacts.recentRecipients(accId) });
});
app.post('/api/accounts/:id/contacts', function(req, res) {
  var acc = db.accounts.get(req.params.id);
  if (!acc) return res.status(404).json({ error: '帐号不存在' });
  var b = req.body || {};
  if (!b.email || !/.+@.+\..+/.test(b.email)) return res.status(400).json({ error: '邮箱格式不正确' });
  if (db.contacts.exist(acc.id, b.email)) return res.status(400).json({ error: '联系人已存在' });
  var id = db.contacts.touch(acc.id, b.email, b.name || '');
  res.json({ id: id });
});
app.post('/api/contacts/:id/star', function(req, res) {
  db.contacts.toggleStar(req.params.id);
  res.json({ ok: true });
});
app.delete('/api/contacts/:id', function(req, res) {
  db.contacts.del(req.params.id);
  res.json({ ok: true });
});

// 新邮件通知轮询: 未读计数 + 最新一封
app.get('/api/accounts/:id/unseen-latest', function(req, res) {
  res.json(db.mails.unseenLatest(req.params.id, 'inbox'));
});

// 草稿更新
app.post('/api/mails/:id/draft', function(req, res) {
  var row = db.mails.find(req.params.id);
  if (!row || row.folder !== 'drafts') return res.status(404).json({ error: '草稿不存在' });
  var b = req.body || {};
  row.to_addr = b.to || '';
  row.subject = b.subject || '(无主题)';
  row.body = b.body || '';
  row.date = Math.floor(Date.now() / 1000);
  db.saveNow();
  res.json({ ok: true });
});

// 草稿（本地保存）
app.post('/api/accounts/:id/drafts', function(req, res) {
  var acc = db.accounts.get(req.params.id);
  if (!acc) return res.status(404).json({ error: '帐号不存在' });
  var b = req.body || {};
  var id = db.mails.insert({ account_id: acc.id, uid: null, folder: 'drafts', subject: b.subject || '(无主题)', from_addr: acc.email, to_addr: b.to || '', date: Math.floor(Date.now() / 1000), body: b.body || '', snippet: '', seen: 1 });
  res.json({ id: id });
});

// 启动 2 秒后为所有帐号开启 IDLE 监听（新邮件秒级入库，单连接不触发频率限制）
setTimeout(function() {
  db.accounts.all().forEach(function(acc) { startIdleWatcher(acc); });
}, 2000);

var PORT = process.env.PORT || 18090;
app.listen(PORT, function() { console.log('MailHub :' + PORT); });
