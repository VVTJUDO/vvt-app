/**
 * VVT: servidor do app.
 * Cole em um NOVO arquivo do Apps Script, ao lado de criar_abas_vvt (ele fornece a lista ABAS).
 * Cada pedido traz o login Google do usuário, que é conferido aqui antes de qualquer leitura ou gravação.
 */
const CLIENT_ID = '718631361035-lsaj1g8me7eoqfl3ccnr6lcbl2117m97.apps.googleusercontent.com';
const FUSO = 'America/Sao_Paulo';
const TABELAS_FILHO = ['Presencas', 'Checkins', 'Graduacoes', 'Pagamentos', 'Competicoes', 'PARQ', 'Termos'];
const CONFIG_PUBLICA = ['pix1', 'pix2', 'exame_data', 'exame_ate', 'polo'];

/** Rode uma vez: cria na aba Config o professor (conta atual), as chaves Pix e o texto do rodapé. */
function prepararConfig() {
  const linhas = ler('Config');
  const tem = linhas.map(l => l.chave);
  [['professores', Session.getActiveUser().getEmail()],
   ['pix1', 'judovvt@gmail.com'],
   ['pix2', '21991540583'],
   ['polo', 'Equipe Vinicius Vidal Team é Polo oficial do Judô Clube Ren-Sei-Kan, registrado na FJERJ e CBJ.']
  ].forEach(([chave, valor]) => { if (!tem.includes(chave)) linhas.push({ chave, valor }); });
  escrever('Config', linhas);
}

function doGet() {
  return ContentService.createTextOutput('VVT servidor ativo');
}

function doPost(e) {
  let saida;
  try {
    const p = JSON.parse(e.postData.contents);
    const email = verificarLogin(p.token);
    const papel = descobrirPapel(email);
    if (!papel.tipo) throw new Error('Este e-mail não está cadastrado. Fale com o professor.');
    const lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try { saida = { ok: true, dados: rotear(p, email, papel) }; } finally { lock.releaseLock(); }
  } catch (err) {
    saida = { ok: false, erro: String(err.message || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(saida)).setMimeType(ContentService.MimeType.JSON);
}

function verificarLogin(token) {
  if (!token) throw new Error('Faça login com o Google.');
  const cache = CacheService.getScriptCache();
  const chave = 't' + Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, token)).slice(0, 40);
  const guardado = cache.get(chave);
  if (guardado) return guardado;
  const r = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(token),
    { muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) throw new Error('Login inválido ou expirado. Entre de novo.');
  const info = JSON.parse(r.getContentText());
  if (info.aud !== CLIENT_ID || String(info.email_verified) !== 'true') throw new Error('Login não autorizado.');
  const email = String(info.email).toLowerCase();
  const restante = Number(info.exp) - Math.floor(Date.now() / 1000);
  cache.put(chave, email, Math.min(300, Math.max(1, restante)));
  return email;
}

function descobrirPapel(email) {
  const separar = s => String(s || '').toLowerCase().split(/[,;\s]+/).filter(Boolean);
  if (separar(lerConfig().professores).includes(email)) return { tipo: 'professor', ids: [] };
  const ids = ler('Alunos').filter(a => separar(a.email_responsavel).includes(email)).map(a => a.id);
  return { tipo: ids.length ? 'responsavel' : null, ids };
}

function rotear(p, email, papel) {
  const prof = papel.tipo === 'professor';
  if (p.acao === 'carregar') return carregar(email, papel);
  if (['gravar', 'config', 'enviar_imagem', 'marcar'].includes(p.acao)) {
    if (!prof) throw new Error('Acesso restrito ao professor.');
    if (p.acao === 'gravar') return gravar(p.tabela, p.linhas);
    if (p.acao === 'config') return gravarConfig(p.chave, p.valor);
    if (p.acao === 'marcar') return marcar(p);
    return salvarImagem(p.nome, p.dataUrl);
  }
  if (p.acao === 'ler_imagem') return lerImagem(p.id, papel);
  if (p.acao === 'lido') return marcarLido(email, p.ultimo_id);
  if (!prof && !papel.ids.includes(String(p.aluno_id))) throw new Error('Aluno não vinculado a este e-mail.');
  if (p.acao === 'checkin') return checkin(p.aluno_id);
  if (p.acao === 'termo') return termo(p, email);
  if (p.acao === 'parq') return parq(p);
  throw new Error('Ação desconhecida.');
}

/** Professor recebe tudo. Responsável recebe só os dados dos próprios filhos. */
function carregar(email, papel) {
  const cfg = lerConfig();
  const prof = papel.tipo === 'professor';
  const out = { papel: papel.tipo, email, tabelas: {}, config: {} };
  Object.keys(ABAS).filter(n => n !== 'Config').forEach(n => {
    let l = ler(n);
    if (!prof) {
      if (n === 'Alunos') l = l.filter(a => papel.ids.includes(a.id));
      else if (TABELAS_FILHO.includes(n)) l = l.filter(x => papel.ids.includes(x.aluno_id));
      else if (n === 'Leituras') l = l.filter(x => x.email === email);
    }
    out.tabelas[n] = l;
  });
  if (!prof) {
    const alunos = out.tabelas.Alunos;
    out.tabelas.Turmas = out.tabelas.Turmas.filter(t => alunos.some(a => a.turma_id === t.id));
    out.tabelas.Planos = out.tabelas.Planos.filter(t => alunos.some(a => a.plano_id === t.id));
  }
  if (!prof) {
    // Só contagem por turma (sem nomes), para o pai decidir se leva o aluno
    const hoje = hojeStr();
    const ativos = ler('Alunos').filter(a => a.ativo !== 'nao');
    const feitos = ler('Checkins').filter(c => c.data === hoje).map(c => c.aluno_id);
    out.confirmados = {};
    out.tabelas.Alunos.forEach(a => {
      if (out.confirmados[a.turma_id]) return;
      const da = ativos.filter(x => x.turma_id === a.turma_id);
      out.confirmados[a.turma_id] = { ok: da.filter(x => feitos.includes(x.id)).length, total: da.length };
    });
  }
  Object.keys(cfg).forEach(k => { if (prof || CONFIG_PUBLICA.includes(k)) out.config[k] = cfg[k]; });
  return out;
}

function gravar(tabela, linhas) {
  if (!ABAS[tabela] || tabela === 'Config') throw new Error('Tabela inválida.');
  if (!Array.isArray(linhas) || linhas.length > 5000) throw new Error('Dados inválidos.');
  escrever(tabela, linhas);
  return { gravadas: linhas.length };
}

function gravarConfig(chave, valor) {
  if (!chave || chave === 'professores') throw new Error('Esta chave só pode ser alterada na planilha.');
  const l = ler('Config');
  const x = l.find(c => c.chave === chave);
  if (x) x.valor = String(valor); else l.push({ chave, valor: String(valor) });
  escrever('Config', l);
  return {};
}

/** Chamada do professor: grava presente/falta (ou limpa) e zera o check-in do aluno naquele dia. */
function marcar(p) {
  const id = String(p.aluno_id), data = String(p.data || hojeStr());
  const l = ler('Presencas').filter(r => !(r.aluno_id === id && r.data === data));
  if (p.situacao === 'presente' || p.situacao === 'falta') l.push({ aluno_id: id, data, situacao: p.situacao });
  escrever('Presencas', l);
  escrever('Checkins', ler('Checkins').filter(r => !(r.aluno_id === id && r.data === data)));
  return {};
}

function checkin(id) {
  const hoje = hojeStr(), aluno = String(id);
  if (ler('Presencas').some(r => r.aluno_id === aluno && r.data === hoje)) {
    throw new Error('A chamada de hoje já foi registrada pelo professor.');
  }
  let l = ler('Checkins');
  const tem = l.some(r => r.aluno_id === aluno && r.data === hoje);
  l = tem ? l.filter(r => !(r.aluno_id === aluno && r.data === hoje)) : l.concat([{ aluno_id: aluno, data: hoje }]);
  escrever('Checkins', l);
  return { ativo: !tem };
}

function termo(p, email) {
  if (!['lgpd', 'img', 'pratica'].includes(p.tipo)) throw new Error('Termo inválido.');
  const l = ler('Termos');
  if (l.some(t => t.aluno_id === String(p.aluno_id) && t.tipo === p.tipo)) throw new Error('Este termo já foi assinado.');
  const cpf = String(p.cpf || '').replace(/\D/g, '');
  if (cpf.length !== 11 || !p.nome) throw new Error('Preencha nome e CPF.');
  const arquivo = salvarImagem('assinatura-' + p.aluno_id + '-' + p.tipo + '.png', p.assinatura).id;
  l.push({
    aluno_id: String(p.aluno_id), tipo: p.tipo, data_hora: new Date().toISOString(), email,
    nome: String(p.nome), cpf, autorizado: p.autorizado ? 'sim' : 'nao',
    texto_aceito: String(p.texto || ''), assinatura_arquivo: arquivo
  });
  escrever('Termos', l);
  return {};
}

function parq(p) {
  const r = p.respostas;
  if (!Array.isArray(r) || r.length !== 7) throw new Error('Responda as 7 perguntas.');
  const l = ler('PARQ').filter(x => x.aluno_id !== String(p.aluno_id));
  const linha = { aluno_id: String(p.aluno_id), data: hojeStr() };
  r.forEach((v, i) => { linha['p' + (i + 1)] = v ? 'sim' : 'nao'; });
  l.push(linha);
  escrever('PARQ', l);
  return {};
}

function marcarLido(email, ultimoId) {
  const l = ler('Leituras').filter(x => x.email !== email);
  l.push({ email, ultimo_aviso_id: String(ultimoId) });
  escrever('Leituras', l);
  return {};
}

function pasta() {
  const it = DriveApp.getFoldersByName('VVT Arquivos');
  return it.hasNext() ? it.next() : DriveApp.createFolder('VVT Arquivos');
}

function salvarImagem(nome, dataUrl) {
  const m = /^data:(image\/(?:png|jpeg));base64,(.+)$/.exec(dataUrl || '');
  if (!m) throw new Error('Imagem inválida.');
  const blob = Utilities.newBlob(Utilities.base64Decode(m[2]), m[1], String(nome).replace(/[^\w.-]/g, '_'));
  return { id: pasta().createFile(blob).getId() };
}

function lerImagem(id, papel) {
  const permitido = papel.tipo === 'professor'
    || ler('Avisos').some(a => a.imagem_arquivo === id)
    || ler('Alunos').some(a => papel.ids.includes(a.id) && a.carteirinha_fjerj_arquivo === id)
    || ler('Termos').some(t => papel.ids.includes(t.aluno_id) && t.assinatura_arquivo === id);
  if (!permitido) throw new Error('Arquivo não permitido.');
  const f = DriveApp.getFileById(id);
  return { dataUrl: 'data:' + f.getMimeType() + ';base64,' + Utilities.base64Encode(f.getBlob().getBytes()) };
}

/* ---------- Planilha ---------- */
function hojeStr() { return Utilities.formatDate(new Date(), FUSO, 'yyyy-MM-dd'); }

function aba(nome) {
  const a = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(nome);
  if (!a) throw new Error('Aba ' + nome + ' não existe. Rode criarAbas.');
  return a;
}

function ler(nome) {
  const v = aba(nome).getDataRange().getValues();
  if (v.length < 2) return [];
  const cab = v[0];
  return v.slice(1).filter(r => r.some(c => c !== ''))
    .map(r => Object.fromEntries(cab.map((k, i) => [k, String(r[i])])));
}

function lerConfig() {
  const c = {};
  ler('Config').forEach(l => { c[l.chave] = l.valor; });
  return c;
}

function escrever(nome, linhas) {
  const a = aba(nome), cols = ABAS[nome], precisa = linhas.length + 1;
  if (a.getMaxRows() < precisa) a.insertRowsAfter(a.getMaxRows(), precisa - a.getMaxRows());
  if (a.getMaxRows() > 1) a.getRange(2, 1, a.getMaxRows() - 1, cols.length).clearContent();
  if (!linhas.length) return;
  const faixa = a.getRange(2, 1, linhas.length, cols.length);
  faixa.setNumberFormat('@');
  faixa.setValues(linhas.map(l => cols.map(c => (l[c] == null ? '' : String(l[c])))));
}
