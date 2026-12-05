/**
 * LeadScraper Pro — Frontend (script.js)
 * =============================================================================
 * Camada de interface. Toda regra sensível (créditos, promoção a admin, busca
 * na API de leads) vive nas Cloud Functions (functions/index.js) — este
 * arquivo só chama essas funções e renderiza o resultado. Operações que o
 * próprio dono do dado pode fazer com segurança (CRUD dos próprios leads,
 * templates, tema) continuam client-side, protegidas pelas firestore.rules.
 *
 * Organização (procure pelos cabeçalhos ====):
 *   ESTADO · REFERÊNCIAS DOM · UTILITÁRIOS · MODAIS · TEMA · AUTENTICAÇÃO ·
 *   SESSÃO (listeners em tempo real) · NAVEGAÇÃO · BUSCA DE LEADS ·
 *   CARTEIRA DE LEADS (filtros/tabela/paginação) · MENSAGENS · TEMPLATES ·
 *   ADMINISTRAÇÃO · DASHBOARD/GRÁFICOS · EXPORTAÇÃO · EVENT LISTENERS · INIT
 * =============================================================================
 */

"use strict";

const auth = firebase.auth();
const db = firebase.firestore();

// Precisa bater com defaultSignupCredits() em firestore.rules — como regras
// do Firestore não importam constantes externas, o valor é duplicado lá de
// propósito. Se mudar aqui, mude lá também.
const DEFAULT_SIGNUP_CREDITS = 10;
const DEFAULT_TEMPLATE =
  `Olá! Encontrei a {empresa} pesquisando por {nicho} em {cidade}.
Gostaria de apresentar uma solução completa que ajuda empresas a vender mais e fidelizar clientes através de:
✅ Atendimento automático via WhatsApp ✅ Agendamentos online ✅ Lembretes automáticos ✅ CRM para gestão de clientes e leads ✅ Campanhas de fidelização ✅ Recuperação de clientes inativos ✅ Relatórios e acompanhamento de resultados
Você pode testar gratuitamente e conhecer a plataforma acessando:
https://www.zensalon.com.br
Posso lhe enviar mais informações?`;

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function scoreLead(rating, reviewCount) {
  const r = Number(rating) || 0;
  const c = Number(reviewCount) || 0;
  if (r >= 4.3 && c >= 15) return "quente";
  if (r >= 3.7 && c >= 4) return "morno";
  return "frio";
}

// Registra uma ação sensível (crédito, promoção, configuração) na coleção
// auditLog. Nunca bloqueia o fluxo principal se falhar — é só rastro.
async function writeAuditLog(entry) {
  if (!currentUser) return;
  try {
    await db.collection("auditLog").add({
      ...entry,
      performedByUid: currentUser.uid,
      timestamp: firebase.firestore.FieldValue.serverTimestamp(),
    });
  } catch (err) {
    console.warn("Não foi possível gravar o log de auditoria:", err);
  }
}

// ============================== ESTADO ==============================

let currentUser = null;
let currentUserProfile = null;
let walletLeads = [];
let messageLog = [];
let globalConfig = { maxLeadsPerSearch: 150, maxResultsPerPage: 150 };

let unsubProfile = null;
let unsubLeads = null;
let unsubMessages = null;
let unsubConfig = null;

let currentSearchLeads = [];
let searchIsMock = false;
let editingLeadId = null;
let activeView = "dashboard";

let currentPage = 1;
let pageSize = 50;
const filters = { text: "", neighborhood: "", status: "", score: "", niche: "", minRating: 0 };

let walletView = "list"; // "list" | "kanban"
const KANBAN_COLUMNS = [
  "Novo", "Contatado", "Interessado", "Negociação", "Convertido",
  "Não interessado", "Telefone sem WhatsApp",
];
const STATUS_COLOR_VAR = {
  "Novo": "--status-novo",
  "Contatado": "--status-contatado",
  "Interessado": "--status-interessado",
  "Negociação": "--status-negociacao",
  "Convertido": "--status-convertido",
  "Não interessado": "--status-nao-interessado",
  "Telefone sem WhatsApp": "--status-tel-sem-wpp",
};
let draggedLeadId = null;

let charts = { status: null, niche: null };
let confirmResolver = null;

// ============================== REFERÊNCIAS DOM ==============================

const $ = (id) => document.getElementById(id);

const authSection = $("auth-section");
const appShell = $("app-shell");
const loginBox = $("login-box");
const registerBox = $("register-box");
const forgotBox = $("forgot-box");

const userNameDisplay = $("user-name-display");
const userAvatar = $("user-avatar");
const leadsBalanceDisplay = $("leads-balance-display");
const adminSection = $("admin-section");

const resultsPanel = $("results-panel");
const searchResultsBody = $("search-results-body");
const resultCountSpan = $("result-count");
const apiStatusBox = $("api-status-box");
const btnSaveLeads = $("btn-save-leads");
const searchCreditsHint = $("search-credits-hint");

const leadsBody = $("leads-body");
const walletCountLabel = $("wallet-count-label");
const filterNicheSelect = $("filter-niche");
const templatesList = $("templates-list");

const toastContainer = $("toast-container");

// ============================== UTILITÁRIOS ==============================

function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, (m) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[m]));
}

function normalizeString(str) {
  if (!str) return "";
  return String(str).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function debounce(fn, delay = 250) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), delay);
  };
}

function cleanPhone(phone) {
  return String(phone || "").replace(/\D/g, "");
}

function statusToClass(status) {
  return "status-" + String(status || "Novo").toLowerCase().replace(/\s+/g, "-");
}

function scoreMeta(score) {
  const map = {
    quente: { emoji: "🔥", label: "Quente" },
    morno: { emoji: "🟡", label: "Morno" },
    frio: { emoji: "🔵", label: "Frio" },
  };
  return map[score] || map.frio;
}

function toDate(ts) {
  if (!ts) return null;
  if (typeof ts.toDate === "function") return ts.toDate();
  return new Date(ts);
}

function formatDateShort(ts) {
  const date = toDate(ts);
  if (!date) return "—";
  return date.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "2-digit" });
}

function timeAgo(ts) {
  const date = toDate(ts);
  if (!date) return "agora mesmo";
  const diffMs = Date.now() - date.getTime();
  const diffMin = Math.floor(diffMs / 60000);
  if (diffMin < 1) return "agora mesmo";
  if (diffMin < 60) return `há ${diffMin} min`;
  const diffH = Math.floor(diffMin / 60);
  if (diffH < 24) return `há ${diffH} h`;
  const diffD = Math.floor(diffH / 24);
  if (diffD < 30) return `há ${diffD} d`;
  return formatDateShort(ts);
}

function isWithinDays(ts, days) {
  const date = toDate(ts);
  if (!date) return false;
  return Date.now() - date.getTime() <= days * 86400000;
}

function showToast(message, type = "info", timeout = 4500) {
  const icons = { success: "fa-circle-check", error: "fa-circle-exclamation", warning: "fa-triangle-exclamation", info: "fa-circle-info" };
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.innerHTML = `<i class="fa-solid ${icons[type] || icons.info}"></i><span>${escapeHtml(message)}</span>`;
  toastContainer.appendChild(el);
  setTimeout(() => el.remove(), timeout);
}

function setValidationMsg(el, message, type) {
  el.textContent = message || "";
  el.classList.remove("success", "error");
  if (type) el.classList.add(type);
}

function setButtonLoading(btn, loading) {
  const label = btn.querySelector(".btn-label");
  const spinner = btn.querySelector(".btn-spinner");
  btn.disabled = loading;
  if (label) label.classList.toggle("hidden", loading);
  if (spinner) spinner.classList.toggle("hidden", !loading);
}

function translateFirebaseError(err) {
  const code = err?.code || "";
  const map = {
    "auth/user-not-found": "E-mail ou senha incorretos.",
    "auth/wrong-password": "E-mail ou senha incorretos.",
    "auth/invalid-credential": "E-mail ou senha incorretos.",
    "auth/invalid-email": "E-mail inválido.",
    "auth/email-already-in-use": "Este e-mail já está cadastrado. Tente entrar.",
    "auth/weak-password": "A senha deve ter no mínimo 6 caracteres.",
    "auth/too-many-requests": "Muitas tentativas. Aguarde alguns minutos e tente novamente.",
    "auth/network-request-failed": "Falha de conexão. Verifique sua internet.",
    "functions/permission-denied": "Você não tem permissão para esta ação.",
    "permission-denied": "Você não tem permissão para esta ação.",
    "resource-exhausted": "Saldo de leads insuficiente.",
    "not-found": "Usuário não encontrado. Confirme o e-mail exato usado no cadastro.",
    "invalid-argument": err?.message || "Dados inválidos.",
    unauthenticated: "Sua sessão expirou. Faça login novamente.",
  };
  return map[code] || err?.message || "Ocorreu um erro inesperado.";
}

// ============================== MODAIS ==============================

function openModal(el) {
  el.classList.remove("hidden");
}
function closeModal(el) {
  el.classList.add("hidden");
}
function bindModalDismiss(modalEl, closeBtnSelectors) {
  closeBtnSelectors.forEach((sel) => {
    const btn = modalEl.querySelector(sel) || document.querySelector(sel);
    if (btn) btn.addEventListener("click", () => closeModal(modalEl));
  });
  modalEl.addEventListener("click", (e) => {
    if (e.target === modalEl) closeModal(modalEl);
  });
}

function confirmDialog(title, message) {
  $("confirm-title").textContent = title;
  $("confirm-message").textContent = message;
  openModal($("confirm-modal"));
  return new Promise((resolve) => { confirmResolver = resolve; });
}

// ============================== TEMA ==============================

function applyTheme(theme) {
  const t = theme === "light" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", t);
  const icon = $("btn-theme-toggle").querySelector("i");
  icon.className = t === "dark" ? "fa-solid fa-moon" : "fa-solid fa-sun";
  renderCharts(); // recolore os gráficos para o novo tema
}

async function toggleTheme() {
  const current = document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
  const next = current === "light" ? "dark" : "light";
  applyTheme(next);
  if (currentUser) {
    try {
      await db.collection("users").doc(currentUser.uid).update({ theme: next });
    } catch (err) {
      console.warn("Não foi possível salvar a preferência de tema:", err);
    }
  }
}

// ============================== AUTENTICAÇÃO ==============================

function toggleAuth(type) {
  [loginBox, registerBox, forgotBox].forEach((b) => b.classList.add("hidden"));
  if (type === "login") loginBox.classList.remove("hidden");
  else if (type === "register") registerBox.classList.remove("hidden");
  else if (type === "forgot") forgotBox.classList.remove("hidden");
}

async function handleLogin(e) {
  e.preventDefault();
  const btn = $("btn-login-submit");
  setButtonLoading(btn, true);
  try {
    await auth.signInWithEmailAndPassword($("login-email").value.trim(), $("login-password").value);
  } catch (err) {
    showToast(translateFirebaseError(err), "error");
  } finally {
    setButtonLoading(btn, false);
  }
}

async function handleRegister(e) {
  e.preventDefault();
  const name = $("reg-name").value.trim();
  const email = normalizeEmail($("reg-email").value);
  const password = $("reg-password").value;
  if (password.length < 6) {
    showToast("A senha deve ter no mínimo 6 caracteres.", "error");
    return;
  }
  const btn = $("btn-register-submit");
  setButtonLoading(btn, true);
  try {
    const cred = await auth.createUserWithEmailAndPassword(email, password);
    await cred.user.updateProfile({ displayName: name });

    // Sem Cloud Functions, o próprio cliente cria o perfil — as
    // firestore.rules obrigam exatamente estes valores padrão (credits,
    // isAdmin) e rejeitam qualquer tentativa de manipular o payload.
    await db.collection("users").doc(cred.user.uid).set({
      name: name || email,
      email,
      credits: DEFAULT_SIGNUP_CREDITS,
      isAdmin: false,
      templates: [{ id: "default", name: "Padrão", content: DEFAULT_TEMPLATE }],
      theme: "dark",
      createdAt: firebase.firestore.FieldValue.serverTimestamp(),
    });

    showToast("Conta criada com sucesso! Você já recebeu seus créditos iniciais.", "success");
  } catch (err) {
    showToast(translateFirebaseError(err), "error");
  } finally {
    setButtonLoading(btn, false);
  }
}

async function handleForgot(e) {
  e.preventDefault();
  const btn = $("btn-forgot-submit");
  setButtonLoading(btn, true);
  try {
    await auth.sendPasswordResetEmail($("forgot-email").value.trim());
    showToast("E-mail de recuperação enviado! Verifique sua caixa de entrada.", "success");
    toggleAuth("login");
  } catch (err) {
    showToast(translateFirebaseError(err), "error");
  } finally {
    setButtonLoading(btn, false);
  }
}

async function logout() {
  stopUserSession();
  await auth.signOut();
}

// ============================== SESSÃO (listeners em tempo real) ==============================

function startUserSession(user) {
  currentUser = user;

  unsubProfile = db.collection("users").doc(user.uid).onSnapshot(
    (snap) => {
      if (!snap.exists) return; // o .set() do cadastro ainda está em voo; o próximo snapshot já traz os dados
      currentUserProfile = snap.data();
      renderHeader();
      renderTemplatesList();
      applyTheme(currentUserProfile.theme || "dark");
    },
    (err) => showToast("Erro ao carregar perfil: " + translateFirebaseError(err), "error")
  );

  unsubLeads = db.collection("leads")
    .where("ownerUid", "==", user.uid)
    .orderBy("createdAt", "desc")
    .onSnapshot(
      (snap) => {
        walletLeads = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        updateNicheFilterOptions();
        applyWalletFiltersAndRender();
        renderDashboard();
      },
      (err) => showToast("Erro ao carregar leads: " + translateFirebaseError(err), "error")
    );

  unsubMessages = db.collection("messageLog")
    .where("ownerUid", "==", user.uid)
    .orderBy("createdAt", "desc")
    .onSnapshot(
      (snap) => {
        messageLog = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        renderMessagesView();
        renderDashboard();
      },
      (err) => console.warn("Erro ao carregar histórico de mensagens:", err)
    );

  unsubConfig = db.collection("config").doc("global").onSnapshot(
    (snap) => {
      if (snap.exists) globalConfig = snap.data();
      const max = globalConfig.maxLeadsPerSearch || 150;
      $("limit-max-label").textContent = max;
      $("limit").max = max;
      if (!$("admin-max-leads").value) $("admin-max-leads").placeholder = `Atual: ${max}`;
    },
    () => {}
  );
}

function stopUserSession() {
  [unsubProfile, unsubLeads, unsubMessages, unsubConfig].forEach((u) => u && u());
  unsubProfile = unsubLeads = unsubMessages = unsubConfig = null;
  currentUser = null;
  currentUserProfile = null;
  walletLeads = [];
  messageLog = [];
  currentSearchLeads = [];
}

function renderHeader() {
  if (!currentUserProfile) return;
  userNameDisplay.textContent = currentUserProfile.name || currentUserProfile.email;
  userAvatar.textContent = (currentUserProfile.name || currentUserProfile.email || "?").trim().charAt(0).toUpperCase();
  leadsBalanceDisplay.textContent = currentUserProfile.credits ?? 0;
  adminSection.style.display = currentUserProfile.isAdmin ? "block" : "none";
  searchCreditsHint.textContent = `Saldo atual: ${currentUserProfile.credits ?? 0} lead(s)`;
}

// ============================== NAVEGAÇÃO ==============================

function showView(view) {
  activeView = view;
  document.querySelectorAll(".view").forEach((v) => v.classList.add("hidden"));
  const target = $(`view-${view}`);
  if (target) target.classList.remove("hidden");
  document.querySelectorAll(".nav-btn").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
  if (view === "dashboard") renderDashboard();
}

// ============================== BUSCA DE LEADS ==============================

function generateMockLeadsClient(niche, city, state, neighborhood, limit) {
  const leads = [];
  const bairro = neighborhood || "Centro";
  for (let i = 0; i < limit; i++) {
    const rating = Number((Math.random() * 2 + 3).toFixed(1));
    const reviewCount = Math.floor(Math.random() * 200);
    leads.push({
      name: `${niche} Exemplo ${i + 1}`,
      niche, city, state, neighborhood,
      address: `${bairro}, ${city || "Cidade Exemplo"} - ${state || "BR"}`,
      phone: `(34) 9${Math.floor(Math.random() * 9000) + 1000}-${Math.floor(Math.random() * 9000) + 1000}`,
      website: `https://www.exemplo${i}.com.br`,
      rating, reviewCount,
      score: rating >= 4.3 && reviewCount >= 15 ? "quente" : rating >= 3.7 ? "morno" : "frio",
      status: "Novo", notes: "", lastContactAt: null, source: "mock",
      isMock: true,
    });
  }
  return leads;
}

// ============================== FONTE DA BUSCA (Google ou Serper) ==============================
// Guardado só neste navegador (localStorage). A chave do Serper nunca vai ao
// Firestore nem ao console; é enviada apenas ao nosso Worker, que a repassa à Serper.
const SEARCH_SOURCE_KEY = "lsp_search_source";
const SERPER_KEY_STORE = "lsp_serper_key";
function getSearchSource() {
  try { return localStorage.getItem(SEARCH_SOURCE_KEY) === "serper" ? "serper" : "google"; } catch { return "google"; }
}
function getSerperKey() {
  try { return localStorage.getItem(SERPER_KEY_STORE) || ""; } catch { return ""; }
}
function renderSearchSourceConfig() {
  const src = getSearchSource();
  $("search-source-google").checked = src === "google";
  $("search-source-serper").checked = src === "serper";
  $("serper-key-box").style.display = src === "serper" ? "" : "none";
  $("serper-key-input").value = getSerperKey();
  $("serper-key-input").type = "password";
  setValidationMsg($("serper-key-msg"), getSerperKey() ? "Chave guardada neste computador." : "", getSerperKey() ? "success" : null);
}
function handleSearchSourceChange(e) {
  const src = e.target.value === "serper" ? "serper" : "google";
  try { localStorage.setItem(SEARCH_SOURCE_KEY, src); } catch {}
  renderSearchSourceConfig();
  showToast(src === "serper" ? "Fonte da busca: Serper." : "Fonte da busca: Google.", "success");
}
function handleSerperKeySave() {
  const key = $("serper-key-input").value.trim();
  if (!key) { setValidationMsg($("serper-key-msg"), "Cole a chave antes de salvar.", "error"); return; }
  try { localStorage.setItem(SERPER_KEY_STORE, key); } catch {}
  setValidationMsg($("serper-key-msg"), "Chave salva neste computador.", "success");
}
function handleSerperKeyClear() {
  try { localStorage.removeItem(SERPER_KEY_STORE); } catch {}
  $("serper-key-input").value = "";
  setValidationMsg($("serper-key-msg"), "Chave apagada deste computador.", "success");
}
async function handleSerperKeyTest() {
  const key = $("serper-key-input").value.trim();
  if (!key) { setValidationMsg($("serper-key-msg"), "Cole a chave para testar.", "error"); return; }
  const btn = $("btn-serper-key-test");
  btn.disabled = true;
  setValidationMsg($("serper-key-msg"), "Testando...", null);
  try {
    const idToken = await currentUser.getIdToken();
    const resp = await fetch(LEAD_SEARCH_PROXY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${idToken}` },
      body: JSON.stringify({ test: true, provider: "serper", serperKey: key, niche: "salão de beleza", city: "Uberaba", limit: 1 }),
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.ok && data.ok) {
      try { localStorage.setItem(SERPER_KEY_STORE, key); } catch {}
      setValidationMsg($("serper-key-msg"), `✅ Chave funcionando (veio ${data.count} empresa(s) no teste). Chave salva.`, "success");
    } else {
      setValidationMsg($("serper-key-msg"), `❌ ${data.message || "A chave não funcionou."}`, "error");
    }
  } catch (err) {
    setValidationMsg($("serper-key-msg"), "❌ Não foi possível testar agora. Verifique a internet.", "error");
  } finally {
    btn.disabled = false;
  }
}

async function searchLeadsViaProxy(niche, city, state, neighborhood, limit) {
  const idToken = await currentUser.getIdToken();
  const provider = getSearchSource();
  const payload = { niche, city, state, neighborhood, limit, provider };
  if (provider === "serper") {
    const serperKey = getSerperKey();
    if (!serperKey) {
      const err = new Error("Fonte Serper escolhida, mas falta a chave. Abra Configurações → Fonte da busca e cole a chave do Serper.");
      err.code = "no-serper-key";
      throw err;
    }
    payload.serperKey = serperKey;
  }
  const resp = await fetch(LEAD_SEARCH_PROXY_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${idToken}` },
    body: JSON.stringify(payload),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = new Error(data.message || "Falha ao consultar a API de leads.");
    err.code = data.error || `http-${resp.status}`;
    throw err;
  }
  return { leads: data.leads || [], debug: data.debug || null };
}

async function handleSearchSubmit(e) {
  e.preventDefault();
  const niche = $("niche").value.trim();
  const city = $("city").value.trim();
  const state = $("state").value;
  const neighborhood = $("neighborhood").value.trim();
  const maxAllowed = globalConfig.maxLeadsPerSearch || 150;
  const limit = Math.min(parseInt($("limit").value, 10) || 50, maxAllowed);

  if (!niche) {
    showToast("Informe o nicho ou profissão para buscar.", "error");
    return;
  }

  const btn = $("btn-search-submit");
  setButtonLoading(btn, true);
  apiStatusBox.classList.add("hidden");
  resultsPanel.classList.remove("hidden");

  // Sem créditos: nem chama o proxy (economiza cota da Serper) — cai direto
  // no modo demonstração, igual ao comportamento original.
  if ((currentUserProfile?.credits || 0) <= 0) {
    const leads = generateMockLeadsClient(niche, city, state, neighborhood, Math.min(limit, maxAllowed));
    currentSearchLeads = leads;
    searchIsMock = true;
    renderSearchResults(leads);
    btnSaveLeads.disabled = false;
    apiStatusBox.className = "info-box info";
    apiStatusBox.innerHTML = `<i class="fa-solid fa-circle-info"></i> Saldo de leads insuficiente. Exibindo ${leads.length} lead(s) fictício(s) para demonstração — peça créditos a um administrador para buscar leads reais.`;
    apiStatusBox.classList.remove("hidden");
    setButtonLoading(btn, false);
    return;
  }

  // Trava diária do Google (ligada por padrão; o admin pode mudar ou desligar).
  // Só vale quando a fonte escolhida é o Google.
  const trava = getSearchSource() === "google" ? await checkGoogleDailyLimit() : { blocked: false };
  if (trava.blocked) {
    resultsPanel.classList.add("hidden");
    apiStatusBox.className = "info-box error";
    apiStatusBox.innerHTML = `<i class="fa-solid fa-lock"></i> Trava diária do Google atingida: ${trava.used} de ${trava.limit} página(s) usadas hoje. A busca volta amanhã — ou um administrador pode aumentar ou desligar a trava em Configurações.`;
    apiStatusBox.classList.remove("hidden");
    setButtonLoading(btn, false);
    return;
  }

  searchResultsBody.innerHTML = `
    <tr class="skeleton-row"><td colspan="5"><div class="skeleton-bar"></div></td></tr>
    <tr class="skeleton-row"><td colspan="5"><div class="skeleton-bar"></div></td></tr>
    <tr class="skeleton-row"><td colspan="5"><div class="skeleton-bar"></div></td></tr>`;

  try {
    const { leads, debug } = await searchLeadsViaProxy(niche, city, state, neighborhood, limit);
    if (debug && debug.provider === "google" && debug.pagesQueried > 0) addGoogleDailyPages(debug.pagesQueried);
    currentSearchLeads = leads;
    searchIsMock = false;
    renderSearchResults(leads);
    btnSaveLeads.disabled = leads.length === 0;

    // Débito de créditos: transação no próprio cliente, protegida pelas
    // firestore.rules (um usuário comum só pode DIMINUIR o próprio saldo,
    // nunca abaixo de zero — ver regra de users/{uid}).
    // Cobra só as empresas NOVAS (fora da carteira) e da cidade pedida.
    const { billable, dupCount, outCount, noAddrCount } = classifySearchLeads(leads, city);
    renderSearchResults(leads);
    const userRef = db.collection("users").doc(currentUser.uid);
    const newBalance = await db.runTransaction(async (tx) => {
      const snap = await tx.get(userRef);
      const current = snap.data().credits || 0;
      const toConsume = Math.min(current, billable);
      if (toConsume <= 0) return current;
      const updated = current - toConsume;
      tx.update(userRef, { credits: updated });
      return updated;
    });
    const consumed = (currentUserProfile?.credits || 0) - newBalance;
    writeAuditLog({
      action: "consume_search",
      performedByEmail: currentUserProfile?.email,
      targetUid: currentUser.uid,
      targetEmail: currentUserProfile?.email,
      amount: -consumed,
      balanceAfter: newBalance,
      details: { niche, city, state, neighborhood, returned: leads.length, billable, alreadyInWallet: dupCount, otherCity: outCount, noAddress: noAddrCount },
    });

    const debugLine = debug
      ? `<br><span class="muted small">Diagnóstico: ${debug.pagesQueried} página(s) consultada(s) ${debug.provider === "google" ? "no Google" : "na Serper"}, ${debug.rawResultsTotal} resultado(s) brutos, última página trouxe ${debug.lastPageSize}. Query: "${escapeHtml(debug.query)}"${debug.location ? ` · Local: "${escapeHtml(debug.location)}"` : ""}</span>`
      : "";
    apiStatusBox.className = "info-box success";
    const freeParts = [];
    if (dupCount) freeParts.push(`${dupCount} já na carteira`);
    if (outCount) freeParts.push(`${outCount} de outra cidade`);
    if (noAddrCount) freeParts.push(`${noAddrCount} sem endereço`);
    const freeTxt = freeParts.length ? ` Sem cobrança: ${freeParts.join(", ")}.` : "";
    apiStatusBox.innerHTML = `<i class="fa-solid fa-circle-check"></i> ${leads.length} lead(s) encontrados, ${billable} novo(s) da cidade.${freeTxt} Créditos consumidos: ${consumed}. Saldo atual: ${newBalance}.${debugLine}`;
    apiStatusBox.classList.remove("hidden");
  } catch (err) {
    if (err.code === "unauthenticated") {
      showToast("Sua sessão expirou. Faça login novamente.", "error");
    } else {
      searchResultsBody.innerHTML = `<tr><td colspan="5" class="empty-row">Não foi possível concluir a busca.</td></tr>`;
      apiStatusBox.className = "info-box error";
      apiStatusBox.innerHTML = `<i class="fa-solid fa-triangle-exclamation"></i> ${escapeHtml(err.message || "Erro inesperado.")}`;
      apiStatusBox.classList.remove("hidden");
    }
  } finally {
    setButtonLoading(btn, false);
  }
}

// ============================== TRAVA DIÁRIA DO GOOGLE ==============================
// Conta as páginas do Google Places de TODOS os usuários por dia (horário de
// Brasília) em usageDaily/{AAAA-MM-DD}. Ligada por padrão com 30 páginas/dia
// (≈ 900/mês, abaixo das 1.000 grátis por mês do Google). Config em config/global:
// googleDailyLimitEnabled (ausente = ligada) e googleDailyPageLimit (ausente = 30).
const GOOGLE_DAILY_DEFAULT = 30;

function todayKeyBR() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" }); // AAAA-MM-DD
}
function googleLimitConfig() {
  return {
    enabled: globalConfig.googleDailyLimitEnabled !== false,
    limit: Number(globalConfig.googleDailyPageLimit) > 0 ? Number(globalConfig.googleDailyPageLimit) : GOOGLE_DAILY_DEFAULT,
  };
}
async function getGoogleDailyUsed() {
  const snap = await db.collection("usageDaily").doc(todayKeyBR()).get();
  return snap.exists ? (snap.data().googlePages || 0) : 0;
}
async function checkGoogleDailyLimit() {
  const { enabled, limit } = googleLimitConfig();
  if (!enabled) return { blocked: false };
  try {
    const used = await getGoogleDailyUsed();
    return { blocked: used >= limit, used, limit };
  } catch (err) {
    console.warn("Não foi possível ler o uso diário do Google:", err);
    return { blocked: false };
  }
}
async function addGoogleDailyPages(n) {
  try {
    await db.collection("usageDaily").doc(todayKeyBR()).set(
      { googlePages: firebase.firestore.FieldValue.increment(Math.min(3, n)) }, { merge: true });
  } catch (err) {
    console.warn("Não foi possível somar o uso diário do Google:", err);
  }
}
async function renderAdminGoogleLimit() {
  const { enabled, limit } = googleLimitConfig();
  $("admin-google-limit-enabled").checked = enabled;
  $("admin-google-limit").value = limit;
  try {
    const used = await getGoogleDailyUsed();
    $("admin-google-limit-today").textContent = `Hoje: ${used} página(s) do Google usadas (cada página traz até 20 empresas).`;
  } catch { $("admin-google-limit-today").textContent = ""; }
}
async function handleAdminSaveGoogleLimit() {
  const enabled = $("admin-google-limit-enabled").checked;
  const value = parseInt($("admin-google-limit").value, 10);
  if (enabled && (!Number.isFinite(value) || value < 1 || value > 5000)) {
    setValidationMsg($("admin-google-limit-msg"), "Informe de 1 a 5000 páginas por dia.", "error");
    return;
  }
  const btn = $("btn-admin-save-google-limit");
  btn.disabled = true;
  try {
    const data = { googleDailyLimitEnabled: enabled };
    if (Number.isFinite(value) && value >= 1) data.googleDailyPageLimit = value;
    await db.collection("config").doc("global").set(data, { merge: true });
    writeAuditLog({
      action: "admin_update_config", performedByEmail: currentUserProfile.email,
      targetUid: null, targetEmail: null, amount: enabled ? value : 0, balanceAfter: null,
      details: { field: "googleDailyLimit", enabled },
    });
    setValidationMsg($("admin-google-limit-msg"),
      enabled ? `Trava ligada: ${value} página(s) por dia.` : "Trava DESLIGADA: a busca no Google não tem limite diário.", "success");
  } catch (err) {
    setValidationMsg($("admin-google-limit-msg"), translateFirebaseError(err), "error");
  } finally {
    btn.disabled = false;
  }
}

// ==== JUNTAR EMPRESAS REPETIDAS (inicio) ====
// A mesma empresa é reconhecida por: telefone igual (com ou sem 55/DDD formatado),
// OU mesmo link do Google Maps (cid), OU nome igual + endereço igual (rua + número
// e, quando os dois têm, o mesmo CEP; o bairro é ignorado porque cada fonte escreve
// um). Só o nome igual com endereço diferente NÃO junta (pode ser outra filial).
function dupPhoneKey(phone) {
  let d = String(phone || "").replace(/\D/g, "");
  if (d.length >= 12 && d.startsWith("55")) d = d.slice(2);
  d = d.replace(/^0+/, "");
  return d.length >= 10 && !/^(\d)\1+$/.test(d) ? d : "";
}
function dupNameKey(name) {
  return normalizeString(name).replace(/[^a-z0-9]+/g, " ").trim();
}
const DUP_STREET_WORDS = { rua: "r", avenida: "av", travessa: "tv", praca: "pc", alameda: "al", rodovia: "rod", estrada: "estr" };
function dupAddrParts(address) {
  const a = normalizeString(address);
  if (!a || a === "null") return null;
  const cepM = a.match(/\b(\d{5})-?(\d{3})\b/);
  const cep = cepM ? cepM[1] + cepM[2] : "";
  const noCep = (cepM ? a.replace(cepM[0], " ") : a).replace(/\b(brasil|brazil)\b/g, " ").replace(/^[\s,\-]+/, "");
  // Rua + 1º número (ex.: "R. Bernardo Rossi, 291 - Bom Retiro" → "r bernardo rossi 291").
  let m = noCep.match(/^(.*?\d+)/);
  let street = m ? m[1] : noCep.split(/ - |,/)[0];
  street = street.replace(/[^a-z0-9]+/g, " ").trim().split(" ").map((w) => DUP_STREET_WORDS[w] || w).join(" ");
  if (!street || (!/\d/.test(street) && !cep)) return null; // sem número nem CEP: fraco demais
  return { street, cep };
}
function dupSameAddress(a, b) {
  const pa = dupAddrParts(a), pb = dupAddrParts(b);
  if (!pa || !pb || pa.street !== pb.street) return false;
  return !(pa.cep && pb.cep && pa.cep !== pb.cep);
}
// Índice para achar a empresa igual numa lista (carteira ou leads novos).
function makeDupIndex(list) {
  const byPhone = new Map(), byCid = new Map(), byName = new Map();
  const add = (l) => {
    const p = dupPhoneKey(l.phone);
    if (p && !byPhone.has(p)) byPhone.set(p, l);
    if (l.cid && !byCid.has(String(l.cid))) byCid.set(String(l.cid), l);
    const n = dupNameKey(l.name);
    if (n) { if (!byName.has(n)) byName.set(n, []); byName.get(n).push(l); }
  };
  const find = (l) => {
    const p = dupPhoneKey(l.phone);
    if (p && byPhone.has(p)) return byPhone.get(p);
    if (l.cid && byCid.has(String(l.cid))) return byCid.get(String(l.cid));
    const n = dupNameKey(l.name);
    return (n && (byName.get(n) || []).find((o) => dupSameAddress(o.address, l.address))) || null;
  };
  (list || []).forEach(add);
  return { add, find };
}
// Grupos de linhas que são a mesma empresa (cada grupo com 2+ linhas),
// do mais antigo para o mais novo.
function findDuplicateGroups(leads) {
  const parent = leads.map((_, i) => i);
  const root = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const join = (i, j) => { const a = root(i), b = root(j); if (a !== b) parent[b] = a; };
  const firstBy = (keyFn) => {
    const seen = new Map();
    leads.forEach((l, i) => { const k = keyFn(l); if (!k) return; if (seen.has(k)) join(seen.get(k), i); else seen.set(k, i); });
  };
  firstBy((l) => dupPhoneKey(l.phone));
  firstBy((l) => (l.cid ? String(l.cid) : ""));
  const byName = new Map();
  leads.forEach((l, i) => { const n = dupNameKey(l.name); if (!n) return; if (!byName.has(n)) byName.set(n, []); byName.get(n).push(i); });
  for (const idxs of byName.values()) {
    for (let x = 0; x < idxs.length; x++)
      for (let y = x + 1; y < idxs.length; y++)
        if (dupSameAddress(leads[idxs[x]].address, leads[idxs[y]].address)) join(idxs[x], idxs[y]);
  }
  const groups = new Map();
  leads.forEach((l, i) => { const r = root(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(l); });
  const ts = (l) => l.createdAt?.seconds ?? (l.createdAt instanceof Date ? l.createdAt.getTime() / 1000 : Number.MAX_SAFE_INTEGER);
  return [...groups.values()].filter((g) => g.length > 1).map((g) => g.sort((a, b) => ts(a) - ts(b)));
}
const DUP_ALSO_RE = /^Também em: (.*)$/m;
// Junta "incoming" dentro de "target" (muda o target) e devolve só os campos alterados.
// Nicho: fica o do target (1ª vez encontrada); os outros vão para "Também em: ..." nas Observações.
function mergeLeadInto(target, incoming) {
  const upd = {};
  const set = (k, v) => { target[k] = v; upd[k] = v; };
  const empty = (v) => v === null || v === undefined || String(v).trim() === "" || String(v).trim() === "null";
  for (const k of ["phone", "email", "website", "cid", "address", "neighborhood", "city", "state", "placeType"]) {
    if (empty(target[k]) && !empty(incoming[k])) set(k, incoming[k]);
  }
  if (empty(target.rating) && !empty(incoming.rating)) {
    set("rating", incoming.rating);
    set("reviewCount", incoming.reviewCount || 0);
    set("score", scoreLead(incoming.rating, incoming.reviewCount || 0));
  } else if (!(target.reviewCount > 0) && incoming.reviewCount > 0) {
    set("reviewCount", incoming.reviewCount);
  }
  if ((target.status || "Novo") === "Novo" && incoming.status && incoming.status !== "Novo") {
    set("status", incoming.status);
    if (incoming.lastContactAt) set("lastContactAt", incoming.lastContactAt);
  }
  let notes = target.notes || "";
  const inNotes = String(incoming.notes || "").replace(DUP_ALSO_RE, "").trim();
  if (inNotes && !notes.includes(inNotes)) notes = notes ? `${notes}\n${inNotes}` : inNotes;
  const others = [];
  const am = String(incoming.notes || "").match(DUP_ALSO_RE);
  if (am) others.push(...am[1].split(",").map((s) => s.trim()));
  if (empty(target.niche) && !empty(incoming.niche)) set("niche", incoming.niche);
  else if (!empty(incoming.niche)) others.push(incoming.niche);
  const cur = notes.match(DUP_ALSO_RE);
  const also = cur ? cur[1].split(",").map((s) => s.trim()).filter(Boolean) : [];
  for (const n of others) if (n && n !== target.niche && !also.includes(n)) also.push(n);
  if (also.length) {
    const line = `Também em: ${also.join(", ")}`;
    notes = cur ? notes.replace(DUP_ALSO_RE, line) : (notes ? `${notes}\n${line}` : line);
  }
  if (notes !== (target.notes || "")) set("notes", notes);
  return upd;
}
// ==== JUNTAR EMPRESAS REPETIDAS (fim) ====

// Marca cada lead da busca: _dup = já está na carteira (cid, nome+endereço ou telefone);
// _outCity = a cidade foi informada e o endereço não a contém;
// _noAddr = veio sem endereço (não dá para saber se é da cidade) → grátis. Devolve quantos cobrar.
function classifySearchLeads(leads, city) {
  const keyOf = (l) => l.cid || `${normalizeString(l.name)}|${normalizeString(l.address)}`;
  const keys = new Set(walletLeads.map(keyOf));
  const phones = new Set(walletLeads.map((l) => cleanPhone(l.phone)).filter((p) => p && p.length >= 8));
  const idx = makeDupIndex(walletLeads);
  const cityN = normalizeString(city || "").trim();
  let billable = 0, dupCount = 0, outCount = 0, noAddrCount = 0;
  for (const l of leads) {
    const p = cleanPhone(l.phone);
    l._dup = keys.has(keyOf(l)) || (!!p && p.length >= 8 && phones.has(p)) || !!idx.find(l);
    const addr = normalizeString(l.address || "").trim();
    l._outCity = !l._dup && !!cityN && !!addr && !addr.includes(cityN);
    l._noAddr = !l._dup && !l._outCity && !!cityN && !addr;
    if (l._dup) dupCount++;
    else if (l._outCity) outCount++;
    else if (l._noAddr) noAddrCount++;
    else billable++;
  }
  return { billable, dupCount, outCount, noAddrCount };
}

function renderSearchResults(leads) {
  resultCountSpan.textContent = leads.length;
  if (leads.length === 0) {
    searchResultsBody.innerHTML = `<tr><td colspan="5" class="empty-row">Nenhum resultado encontrado. Tente ampliar a região ou simplificar o nicho.</td></tr>`;
    return;
  }
  searchResultsBody.innerHTML = leads.map((lead, idx) => {
    const sc = scoreMeta(lead.score);
    const ratingTxt = lead.rating ? `${lead.rating.toFixed ? lead.rating.toFixed(1) : lead.rating} ⭐ (${lead.reviewCount || 0})` : "Sem avaliação";
    const phone = cleanPhone(lead.phone);
    return `
      <tr>
        <td><span class="lead-name">${escapeHtml(lead.name)}</span><div class="lead-meta">${escapeHtml(lead.niche || "")}${lead._dup ? " · <b>já na carteira (grátis)</b>" : lead._outCity ? " · <b>outra cidade (grátis)</b>" : lead._noAddr ? " · <b>endereço não informado — conferir (grátis)</b>" : ""}</div></td>
        <td><span class="score-pill score-${lead.score}">${sc.emoji} ${sc.label}</span></td>
        <td>${escapeHtml(ratingTxt)}</td>
        <td class="lead-meta">${escapeHtml(lead.address || "")}</td>
        <td>
          <span class="mono-cell">${escapeHtml(lead.phone || "—")}</span>
          ${phone ? `<button class="btn-action whatsapp" data-search-msg="${idx}" title="Gerar abordagem"><i class="fa-brands fa-whatsapp"></i></button>` : ""}
        </td>
      </tr>`;
  }).join("");

  searchResultsBody.querySelectorAll("[data-search-msg]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const lead = currentSearchLeads[Number(btn.dataset.searchMsg)];
      openMessageModalFor(lead, null);
    });
  });
}

async function handleSaveLeads() {
  if (currentSearchLeads.length === 0) return;
  if (searchIsMock) {
    showToast("Leads fictícios são apenas para demonstração e não podem ser salvos. Peça créditos a um administrador.", "warning");
    return;
  }
  const existingKeys = new Set(
    walletLeads.map((l) => l.cid || `${normalizeString(l.name)}|${normalizeString(l.address)}`)
  );
  // A mesma empresa já na carteira (telefone, Maps ou nome+endereço) não vira linha
  // nova: o nicho novo vai para "Também em" e os campos vazios são completados.
  const walletCopy = walletLeads.map((l) => ({ ...l }));
  const walletIdx = makeDupIndex(walletCopy);
  const newIdx = makeDupIndex([]);
  const walletUpdates = new Map(); // id -> campos alterados
  const toSave = [];
  for (const l of currentSearchLeads) {
    if (l._outCity) continue; // outra cidade
    const inWallet = walletIdx.find(l);
    if (inWallet) {
      const upd = mergeLeadInto(inWallet, { ...l, status: "Novo", notes: "" });
      if (Object.keys(upd).length) walletUpdates.set(inWallet.id, { ...(walletUpdates.get(inWallet.id) || {}), ...upd });
      continue;
    }
    const key = l.cid || `${normalizeString(l.name)}|${normalizeString(l.address)}`;
    if (existingKeys.has(key)) continue;
    const inNew = newIdx.find(l);
    if (inNew) { mergeLeadInto(inNew, { ...l, status: "Novo", notes: "" }); continue; }
    const copy = { ...l };
    newIdx.add(copy);
    toSave.push(copy);
  }
  const skipped = currentSearchLeads.length - toSave.length;

  if (toSave.length === 0 && walletUpdates.size === 0) {
    showToast("Nada novo para salvar: esses leads já estão na carteira ou são de outra cidade.", "info");
    return;
  }

  btnSaveLeads.disabled = true;
  try {
    let batch = db.batch();
    let opsInBatch = 0;
    const leadsRef = db.collection("leads");
    for (const [id, upd] of walletUpdates) {
      batch.update(leadsRef.doc(id), upd);
      opsInBatch++;
      if (opsInBatch === 450) { await batch.commit(); batch = db.batch(); opsInBatch = 0; }
    }
    for (const lead of toSave) {
      const docRef = leadsRef.doc();
      batch.set(docRef, {
        ownerUid: currentUser.uid,
        name: lead.name, address: lead.address || "", phone: lead.phone || "",
        website: lead.website || "", rating: lead.rating ?? null, reviewCount: lead.reviewCount || 0,
        cid: lead.cid || null, niche: lead.niche || "", city: lead.city || "",
        state: lead.state || "", neighborhood: lead.neighborhood || "",
        score: lead.score || "frio", status: "Novo", notes: lead.notes || "", lastContactAt: null,
        source: lead.source || "serper",
        createdAt: firebase.firestore.FieldValue.serverTimestamp(),
      });
      opsInBatch++;
      if (opsInBatch === 450) { await batch.commit(); batch = db.batch(); opsInBatch = 0; }
    }
    if (opsInBatch > 0) await batch.commit();

    const joinedTxt = walletUpdates.size ? ` ${walletUpdates.size} empresa(s) que já estavam na carteira foram completadas (nicho novo em "Também em").` : "";
    showToast(
      skipped > 0
        ? `${toSave.length} lead(s) salvos na carteira (${skipped} já existiam, eram repetidos ou de outra cidade).${joinedTxt}`
        : `${toSave.length} lead(s) salvos na carteira.${joinedTxt}`,
      "success"
    );
  } catch (err) {
    showToast("Erro ao salvar leads: " + translateFirebaseError(err), "error");
  } finally {
    btnSaveLeads.disabled = false;
  }
}

// ============================== IMPORTAÇÃO XLSX ==============================

// Mapeia variações de cabeçalho (acentos e maiúsculas não importam, graças a
// normalizeString) para os campos internos do lead. Cobre o formato padrão
// (Estado, Cidade, Nicho Pesquisado, Nome, Telefone, Email, Website,
// Endereço, Tipo, Avaliação, Número de Avaliações) e pequenas variações de
// nomenclatura entre planilhas.
const XLSX_HEADER_MAP = {
  "estado": "state",
  "uf": "state",
  "cidade": "city",
  "nicho pesquisado": "niche",
  "nicho": "niche",
  "nome": "name",
  "empresa": "name",
  "loja": "name",
  "nome da loja": "name",
  "nome loja": "name",
  "nome da empresa": "name",
  "telefone": "phone",
  "fone": "phone",
  "celular": "phone",
  "whatsapp": "phone",
  "celular/whatsapp": "phone",
  "email": "email",
  "e-mail": "email",
  "website": "website",
  "site": "website",
  "endereco": "address",
  "tipo": "placeType",
  "avaliacao": "rating",
  "nota": "rating",
  "numero de avaliacoes": "reviewCount",
  "n de avaliacoes": "reviewCount",
  "qtd de avaliacoes": "reviewCount",
  "qtd avaliacoes": "reviewCount",
  "quantidade de avaliacoes": "reviewCount",
  "avaliacoes": "reviewCount",
  "reviews": "reviewCount",
};

// Quando duas colunas caem no mesmo campo (ex.: "Nome" e "Loja", "Telefone" e
// "Celular"), uma célula vazia nunca apaga a outra; se as duas estiverem
// preenchidas, vale a de maior prioridade (Loja para o nome; Celular/WhatsApp
// para o telefone, que é o que serve para mandar mensagem).
const XLSX_HEADER_PRIORITY = {
  "loja": 2, "nome da loja": 2, "nome loja": 2,
  "celular": 2, "whatsapp": 2, "celular/whatsapp": 2,
};

function mapXlsxRow(rawRow) {
  const lead = {};
  const prio = {};
  for (const [header, value] of Object.entries(rawRow)) {
    const key = normalizeString(header).trim();
    const field = XLSX_HEADER_MAP[key];
    if (!field) continue;
    const filled = String(value ?? "").trim() !== "";
    const p = filled ? (XLSX_HEADER_PRIORITY[key] || 1) : 0;
    if (!(field in lead) || p > prio[field]) { lead[field] = value; prio[field] = p; }
  }
  return lead;
}

function parseXlsxNumber(value) {
  if (value === "" || value === null || value === undefined) return null;
  const n = typeof value === "number" ? value : Number(String(value).trim().replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

async function handleImportXlsxFile(file) {
  const btn = $("btn-import-xlsx");
  setButtonLoading(btn, true);
  try {
    const buffer = await file.arrayBuffer();
    const workbook = XLSX.read(buffer, { type: "array" });
    const firstSheetName = workbook.SheetNames[0];
    if (!firstSheetName) throw new Error("A planilha está vazia.");
    const rawRows = XLSX.utils.sheet_to_json(workbook.Sheets[firstSheetName], { defval: "" });

    if (rawRows.length === 0) {
      showToast("Nenhuma linha encontrada na planilha.", "error");
      return;
    }

    // Mesma chave de deduplicação usada ao salvar resultados de busca:
    // evita reimportar um lead que já está na carteira.
    const existingKeys = new Set(
      walletLeads.map((l) => l.cid || `${normalizeString(l.name)}|${normalizeString(l.address)}`)
    );
    const seenInThisFile = new Set();
    // Mesma empresa (telefone, Maps ou nome+endereço) já na carteira ou mais acima
    // na planilha: junta numa linha só em vez de criar outra.
    const walletIdx = makeDupIndex(walletLeads.map((l) => ({ ...l })));
    const fileIdx = makeDupIndex([]);
    const walletUpdates = new Map();
    const toCreate = [];

    let imported = 0;
    let skippedDuplicate = 0;
    let skippedInvalid = 0;
    let batch = db.batch();
    let opsInBatch = 0;
    const leadsRef = db.collection("leads");

    for (const rawRow of rawRows) {
      const mapped = mapXlsxRow(rawRow);
      const name = String(mapped.name || "").trim();
      const address = String(mapped.address || "").trim();

      if (!name) { skippedInvalid++; continue; }

      const rating = parseXlsxNumber(mapped.rating);
      const reviewCount = parseXlsxNumber(mapped.reviewCount) || 0;
      const row = {
        name, address,
        phone: String(mapped.phone || "").trim(),
        email: String(mapped.email || "").trim(),
        website: String(mapped.website || "").trim(),
        rating, reviewCount,
        cid: null,
        niche: String(mapped.niche || "").trim(),
        city: String(mapped.city || "").trim(),
        state: String(mapped.state || "").trim(),
        neighborhood: "",
        placeType: String(mapped.placeType || "").trim(),
        score: scoreLead(rating, reviewCount),
        status: "Novo", notes: "", lastContactAt: null,
      };

      const inWallet = walletIdx.find(row);
      if (inWallet) {
        const upd = mergeLeadInto(inWallet, row);
        if (Object.keys(upd).length) walletUpdates.set(inWallet.id, { ...(walletUpdates.get(inWallet.id) || {}), ...upd });
        skippedDuplicate++;
        continue;
      }
      const key = `${normalizeString(name)}|${normalizeString(address)}`;
      if (existingKeys.has(key) || seenInThisFile.has(key)) { skippedDuplicate++; continue; }
      const inFile = fileIdx.find(row);
      if (inFile) { mergeLeadInto(inFile, row); skippedDuplicate++; continue; }
      seenInThisFile.add(key);
      fileIdx.add(row);
      toCreate.push(row);
    }

    for (const [id, upd] of walletUpdates) {
      batch.update(leadsRef.doc(id), upd);
      opsInBatch++;
      if (opsInBatch === 450) { await batch.commit(); batch = db.batch(); opsInBatch = 0; }
    }
    for (const row of toCreate) {
      const docRef = leadsRef.doc();
      batch.set(docRef, {
        ownerUid: currentUser.uid,
        ...row,
        source: "xlsx_import",
        createdAt: firebase.firestore.FieldValue.serverTimestamp(),
      });
      imported++;
      opsInBatch++;
      if (opsInBatch === 450) { await batch.commit(); batch = db.batch(); opsInBatch = 0; }
    }
    if (opsInBatch > 0) await batch.commit();

    writeAuditLog({
      action: "import_xlsx",
      performedByEmail: currentUserProfile?.email,
      targetUid: currentUser.uid,
      targetEmail: currentUserProfile?.email,
      amount: imported,
      balanceAfter: null,
      details: { fileName: file.name, imported, skippedDuplicate, skippedInvalid, mergedIntoWallet: walletUpdates.size },
    });

    if (walletUpdates.size > 0) {
      showToast(`${walletUpdates.size} empresa(s) que já estavam na carteira foram completadas com dados da planilha (outros nichos em "Também em").`, "info");
    }
    if (imported === 0) {
      showToast(
        skippedInvalid > 0 && skippedDuplicate === 0
          ? `Nenhum lead importado. ${skippedInvalid} linha(s) sem nome foram ignoradas.`
          : "Todos os leads dessa planilha já estavam na sua carteira.",
        "warning"
      );
    } else {
      const extra = [];
      if (skippedDuplicate > 0) extra.push(`${skippedDuplicate} duplicado(s) ignorado(s)`);
      if (skippedInvalid > 0) extra.push(`${skippedInvalid} linha(s) sem nome ignorada(s)`);
      showToast(
        `${imported} lead(s) importado(s) com sucesso${extra.length ? ` (${extra.join(", ")})` : ""}.`,
        "success"
      );
    }
  } catch (err) {
    showToast("Erro ao importar planilha: " + (err.message || "arquivo inválido."), "error");
  } finally {
    setButtonLoading(btn, false);
  }
}

// ============================== CARTEIRA DE LEADS ==============================

function updateNicheFilterOptions() {
  const niches = [...new Set(walletLeads.map((l) => l.niche).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, "pt-BR", { sensitivity: "base" }));
  const current = filters.niche || filterNicheSelect.value;
  filterNicheSelect.innerHTML = '<option value="">Todos</option>' + niches.map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join("");
  if (niches.includes(current)) filterNicheSelect.value = current;
  else { filterNicheSelect.value = ""; filters.niche = ""; }
  if (!$("niches-modal").classList.contains("hidden")) renderNichesModal();
}

// ============================== GERENCIAR NICHOS ==============================
// Renomear, unificar e excluir nichos. Tudo é feito direto nos documentos da
// coleção "leads" do próprio usuário (as firestore.rules já permitem update e
// delete pelo dono).

function getNicheSummary() {
  const map = new Map();
  for (const l of walletLeads) {
    const n = l.niche || "";
    if (!n) continue;
    if (!map.has(n)) map.set(n, { name: n, count: 0, cities: new Map() });
    const item = map.get(n);
    item.count++;
    const city = (l.city || "").trim();
    if (city) item.cities.set(city, (item.cities.get(city) || 0) + 1);
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name, "pt-BR", { sensitivity: "base" }));
}

function leadIdsOfNiche(niche) {
  return walletLeads.filter((l) => (l.niche || "") === niche).map((l) => l.id);
}

async function commitInBatches(ids, apply) {
  const leadsRef = db.collection("leads");
  let batch = db.batch();
  let ops = 0;
  for (const id of ids) {
    apply(batch, leadsRef.doc(id));
    ops++;
    if (ops === 450) { await batch.commit(); batch = db.batch(); ops = 0; }
  }
  if (ops > 0) await batch.commit();
}

function renderNichesModal() {
  const list = getNicheSummary();
  const body = $("niches-table-body");
  if (list.length === 0) {
    body.innerHTML = `<tr><td colspan="3" class="empty-row">Nenhum nicho na carteira.</td></tr>`;
  } else {
    body.innerHTML = list.map((n) => {
      const cities = [...n.cities.entries()].sort((a, b) => b[1] - a[1]);
      const cityTxt = cities.length === 0 ? "—"
        : cities.map(([c, q]) => cities.length > 1 ? `${c} (${q})` : c).join(", ");
      return `<tr><td>${escapeHtml(n.name)}</td><td>${escapeHtml(cityTxt)}</td><td>${n.count}</td></tr>`;
    }).join("");
  }
  const opts = list.map((n) => `<option value="${escapeHtml(n.name)}">${escapeHtml(n.name)} (${n.count})</option>`).join("");
  const empty = '<option value="">— escolha —</option>';
  ["niche-rename-from", "niche-merge-from", "niche-merge-to", "niche-delete"].forEach((id) => {
    const sel = $(id);
    const keep = sel.value;
    sel.innerHTML = empty + opts;
    if (list.some((n) => n.name === keep)) sel.value = keep;
  });
}

function openNichesModal() {
  renderNichesModal();
  openModal($("niches-modal"));
}

async function handleNicheRename() {
  const from = $("niche-rename-from").value;
  const to = $("niche-rename-to").value.trim();
  if (!from) return showToast("Escolha o nicho atual.", "error");
  if (!to) return showToast("Informe o novo nome.", "error");
  if (to === from) return showToast("O novo nome é igual ao atual.", "error");
  const ids = leadIdsOfNiche(from);
  const exists = getNicheSummary().find((n) => n.name === to);
  const msg = exists
    ? `Já existe o nicho "${to}". Os ${ids.length} lead(s) de "${from}" vão para ele (os dois viram um só). Continuar?`
    : `Alterar "${from}" para "${to}" em ${ids.length} lead(s)?`;
  if (!(await confirmDialog("Alterar nome do nicho", msg))) return;
  const btn = $("btn-niche-rename");
  btn.disabled = true;
  try {
    await commitInBatches(ids, (b, ref) => b.update(ref, { niche: to }));
    if (filters.niche === from) { filters.niche = to; }
    $("niche-rename-to").value = "";
    showToast(`Nicho alterado: ${ids.length} lead(s) agora em "${to}".`, "success");
    writeAuditLog({ action: "niche_rename", performedByEmail: currentUserProfile?.email, targetUid: currentUser.uid,
      targetEmail: currentUserProfile?.email, amount: ids.length, balanceAfter: null, details: { from, to } });
  } catch (err) {
    showToast("Erro ao alterar o nicho: " + translateFirebaseError(err), "error");
  } finally {
    btn.disabled = false;
  }
}

async function handleNicheMerge() {
  const from = $("niche-merge-from").value;
  const to = $("niche-merge-to").value;
  if (!from || !to) return showToast("Escolha os dois nichos.", "error");
  if (from === to) return showToast("Escolha dois nichos diferentes.", "error");
  const ids = leadIdsOfNiche(from);
  const ok = await confirmDialog("Unificar nichos",
    `Os ${ids.length} lead(s) de "${from}" vão para "${to}" e o nicho "${from}" deixa de existir. Continuar?`);
  if (!ok) return;
  const btn = $("btn-niche-merge");
  btn.disabled = true;
  try {
    await commitInBatches(ids, (b, ref) => b.update(ref, { niche: to }));
    if (filters.niche === from) { filters.niche = to; }
    showToast(`Unificado: ${ids.length} lead(s) passaram para "${to}".`, "success");
    writeAuditLog({ action: "niche_merge", performedByEmail: currentUserProfile?.email, targetUid: currentUser.uid,
      targetEmail: currentUserProfile?.email, amount: ids.length, balanceAfter: null, details: { from, to } });
  } catch (err) {
    showToast("Erro ao unificar: " + translateFirebaseError(err), "error");
  } finally {
    btn.disabled = false;
  }
}

async function handleNicheDelete() {
  const niche = $("niche-delete").value;
  if (!niche) return showToast("Escolha o nicho.", "error");
  const ids = leadIdsOfNiche(niche);
  const ok = await confirmDialog("Excluir nicho inteiro",
    `Apagar o nicho "${niche}" e os ${ids.length} lead(s) dele? Não tem como desfazer.`);
  if (!ok) return;
  const btn = $("btn-niche-delete");
  btn.disabled = true;
  try {
    await commitInBatches(ids, (b, ref) => b.delete(ref));
    if (filters.niche === niche) { filters.niche = ""; }
    showToast(`Nicho "${niche}" excluído (${ids.length} lead(s)).`, "success");
    writeAuditLog({ action: "niche_delete", performedByEmail: currentUserProfile?.email, targetUid: currentUser.uid,
      targetEmail: currentUserProfile?.email, amount: ids.length, balanceAfter: null, details: { niche } });
  } catch (err) {
    showToast("Erro ao excluir o nicho: " + translateFirebaseError(err), "error");
  } finally {
    btn.disabled = false;
  }
}

// ============================== VOLTAR À TELA INICIAL (logo) ==============================
// Deixa tudo como logo depois do login: Painel, formulário de busca limpo,
// sem resultados na tela, filtros da carteira zerados e modais fechados.
function goHome() {
  document.querySelectorAll(".modal:not(.hidden)").forEach((m) => closeModal(m));
  $("user-dropdown").classList.add("hidden");

  $("lead-search-form").reset();
  $("limit").value = 50;
  currentSearchLeads = [];
  searchResultsBody.innerHTML = "";
  resultCountSpan.textContent = "0";
  resultsPanel.classList.add("hidden");
  apiStatusBox.classList.add("hidden");
  apiStatusBox.innerHTML = "";
  btnSaveLeads.disabled = true;

  Object.assign(filters, { text: "", neighborhood: "", status: "", score: "", niche: "", minRating: 0 });
  ["filter-text", "filter-neighborhood"].forEach((id) => { $(id).value = ""; });
  ["filter-status", "filter-score", "filter-niche"].forEach((id) => { $(id).value = ""; });
  $("filter-min-rating").value = "0";
  currentPage = 1;
  if (walletView !== "list") setWalletView("list");
  else applyWalletFiltersAndRender();

  renderHeader();
  showView("dashboard");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

// ============================== SUPER PROCURA ==============================
// 05/12/2026 (como a do Rede Conecta): uma caixa só no alto da tela acha o lead
// digitando qualquer pedaço — nome, telefone, nicho, bairro, endereço, cidade,
// UF, e-mail, site, status ou observações —, sem ligar para acento nem
// maiúscula. Várias palavras = todas precisam aparecer ("barbearia abadia").
// Número com 3+ dígitos procura também no telefone sem pontuação
// ("99123" acha "(34) 99123-4567"). Tudo sobre os leads já carregados.
const spCache = new WeakMap();
function spTexto(lead) {
  let c = spCache.get(lead);
  if (!c) {
    const campos = [lead.name, lead.niche, lead.neighborhood, lead.address, lead.city, lead.state,
      lead.phone, lead.email, lead.website, lead.status, lead.notes];
    c = { txt: normalizeString(campos.filter(Boolean).join(" | ")), dig: String(lead.phone || "").replace(/\D/g, ""),
      nome: normalizeString(lead.name) };
    spCache.set(lead, c);
  }
  return c;
}
function spPalavras(q) {
  return normalizeString(q).split(/\s+/).filter(Boolean).map((p) => {
    let d = p.replace(/\D/g, "");
    if (d.length >= 12 && d.startsWith("55")) d = d.slice(2); // +55 do Brasil
    return { p, d: d.length >= 3 ? d : "" };
  });
}
function spCombina(lead, palavras) {
  const c = spTexto(lead);
  return palavras.every(({ p, d }) => c.txt.includes(p) || (d && c.dig.includes(d)));
}
// Todos os leads que batem, os de nome parecido primeiro.
function superProcurar(q) {
  const palavras = spPalavras(q);
  if (!palavras.length) return [];
  const qn = normalizeString(q).trim();
  const peso = (l) => { const n = spTexto(l).nome; return n.startsWith(qn) ? 0 : n.includes(qn) ? 1 : 2; };
  return walletLeads.filter((l) => spCombina(l, palavras))
    .map((l) => ({ l, w: peso(l) }))
    .sort((a, b) => a.w - b.w || String(a.l.name || "").localeCompare(String(b.l.name || ""), "pt-BR", { numeric: true }))
    .map((x) => x.l);
}

const SP_TELAS = [
  { titulo: "Painel", chaves: "painel inicio graficos resumo", ir: () => showView("dashboard") },
  { titulo: "Prospecção (nova busca no Google)", chaves: "prospeccao nova busca buscar google raspar", ir: () => { showView("leads"); $("niche").focus(); } },
  { titulo: "Minha carteira de leads", chaves: "carteira leads lista kanban", ir: () => spIrParaCarteira("") },
  { titulo: "Mensagens (histórico de envios)", chaves: "mensagens envios historico whatsapp", ir: () => showView("messages") },
  { titulo: "Configurações e modelos de mensagem", chaves: "configuracoes modelos mensagem chave serper fonte", ir: () => $("btn-config").click() },
  { titulo: "Gerenciar nichos", chaves: "gerenciar nichos renomear unificar", ir: () => { showView("leads"); openNichesModal(); } },
  { titulo: "Juntar repetidas", chaves: "juntar repetidas duplicadas duplicatas", ir: () => { showView("leads"); $("btn-dedup-leads").click(); } },
  { titulo: "Importar XLSX", chaves: "importar xlsx planilha excel", ir: () => { showView("leads"); $("btn-import-xlsx").click(); } },
  { titulo: "Exportar XLSX", chaves: "exportar xlsx planilha excel baixar", ir: () => { showView("leads"); $("btn-export-wallet-xlsx").click(); } },
];
const SP_MAX = 8;
let spLinhas = [];
let spAtivo = 0;

// Abre a carteira só com o que foi procurado (zera os outros filtros para não esconder nada).
function spIrParaCarteira(q) {
  Object.assign(filters, { text: q, neighborhood: "", status: "", score: "", niche: "", minRating: 0 });
  $("filter-text").value = q;
  $("filter-neighborhood").value = "";
  ["filter-status", "filter-score", "filter-niche"].forEach((id) => { $(id).value = ""; });
  $("filter-min-rating").value = "0";
  currentPage = 1;
  showView("leads");
  if (walletView !== "list") setWalletView("list"); else applyWalletFiltersAndRender();
  const alvo = $("filter-text").closest(".panel");
  if (alvo) alvo.scrollIntoView({ behavior: "smooth", block: "start" });
}

function spFechar() {
  $("sp-resultados").classList.add("hidden");
}

function spRender() {
  const q = $("sp-input").value;
  const box = $("sp-resultados");
  $("sp-limpar").classList.toggle("hidden", !q);
  const t = normalizeString(q).trim();
  if (!t) { spLinhas = []; spFechar(); return; }

  const achados = superProcurar(q);
  const telas = t.length >= 2 ? SP_TELAS.filter((x) => normalizeString(x.titulo).includes(t) || x.chaves.includes(t)).slice(0, 3) : [];
  spLinhas = [];
  let html = "";

  if (achados.length) {
    html += `<div class="sp-grupo">${achados.length === 1 ? "1 lead encontrado" : `${achados.length.toLocaleString("pt-BR")} leads encontrados`}</div>`;
    achados.slice(0, SP_MAX).forEach((l) => {
      const i = spLinhas.push({ ir: () => openEditLeadModal(l.id) }) - 1;
      const local = [l.neighborhood, l.city && l.state ? `${l.city}/${l.state}` : l.city].filter(Boolean).join(" · ");
      const sub = [l.niche, local, l.phone].filter(Boolean).map(escapeHtml).join(" · ");
      html += `<button type="button" class="sp-item" role="option" data-i="${i}">
        <span class="sp-nome">${escapeHtml(l.name || "(sem nome)")}
          <span class="badge ${statusToClass(l.status)}"><span class="badge-dot"></span>${escapeHtml(l.status || "Novo")}</span></span>
        <span class="sp-sub">${sub || escapeHtml(l.address || "")}</span>
      </button>`;
    });
    const i = spLinhas.push({ ir: () => spIrParaCarteira(q.trim()) }) - 1;
    html += `<button type="button" class="sp-item sp-todos" role="option" data-i="${i}">
      <i class="fa-solid fa-list"></i> ${achados.length > SP_MAX ? `Ver os ${achados.length.toLocaleString("pt-BR")} na carteira` : "Ver na carteira"} (e exportar, mandar mensagem…)
    </button>`;
  }
  if (telas.length) {
    html += `<div class="sp-grupo">Telas</div>`;
    telas.forEach((x) => {
      const i = spLinhas.push({ ir: x.ir }) - 1;
      html += `<button type="button" class="sp-item" role="option" data-i="${i}"><span class="sp-nome"><i class="fa-solid fa-arrow-right"></i> ${escapeHtml(x.titulo)}</span></button>`;
    });
  }
  if (!spLinhas.length) {
    html = `<div class="sp-vazio">${walletLeads.length ? `Nenhum lead com "${escapeHtml(q.trim())}" na carteira.` : "Sua carteira ainda está vazia."}</div>`;
  }

  box.innerHTML = html;
  box.classList.remove("hidden");
  spAtivo = 0;
  spMarcar();
}

function spMarcar() {
  $("sp-resultados").querySelectorAll(".sp-item").forEach((b) => {
    const meu = Number(b.dataset.i) === spAtivo;
    b.classList.toggle("ativo", meu);
    b.setAttribute("aria-selected", meu ? "true" : "false");
    if (meu) b.scrollIntoView({ block: "nearest" });
  });
}

function spEscolher(i) {
  const linha = spLinhas[i];
  if (!linha) return;
  spFechar();
  $("sp-input").blur();
  linha.ir();
}

function setupSuperProcura() {
  const inp = $("sp-input");
  const box = $("sp-resultados");
  inp.addEventListener("input", spRender);
  inp.addEventListener("focus", () => { if (inp.value.trim()) spRender(); });
  inp.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); spAtivo = Math.min(spAtivo + 1, spLinhas.length - 1); spMarcar(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); spAtivo = Math.max(spAtivo - 1, 0); spMarcar(); }
    else if (e.key === "Enter") { e.preventDefault(); spEscolher(spAtivo); }
    else if (e.key === "Escape") { e.stopPropagation(); spFechar(); inp.blur(); }
  });
  box.addEventListener("mousedown", (e) => e.preventDefault()); // não perde o foco antes do clique
  box.addEventListener("click", (e) => {
    const b = e.target.closest(".sp-item");
    if (b) spEscolher(Number(b.dataset.i));
  });
  box.addEventListener("mousemove", (e) => {
    const b = e.target.closest(".sp-item");
    if (b && Number(b.dataset.i) !== spAtivo) { spAtivo = Number(b.dataset.i); spMarcar(); }
  });
  $("sp-limpar").addEventListener("click", () => { inp.value = ""; spRender(); inp.focus(); });
  inp.addEventListener("blur", () => setTimeout(spFechar, 150));
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k" && !appShell.classList.contains("hidden")) {
      e.preventDefault();
      inp.focus();
      inp.select();
      inp.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  });
}

function getFilteredWallet() {
  let list = [...walletLeads];
  if (filters.text) {
    // Mesmo jeito da Super procura: qualquer pedaço, sem acento, telefone por dígitos.
    const palavras = spPalavras(filters.text);
    if (palavras.length) list = list.filter((l) => spCombina(l, palavras));
  }
  if (filters.neighborhood) {
    const q = normalizeString(filters.neighborhood);
    list = list.filter((l) => normalizeString(l.address).includes(q) || normalizeString(l.neighborhood).includes(q));
  }
  if (filters.status) list = list.filter((l) => l.status === filters.status);
  if (filters.score) list = list.filter((l) => l.score === filters.score);
  if (filters.niche) list = list.filter((l) => l.niche === filters.niche);
  if (filters.minRating > 0) list = list.filter((l) => (l.rating || 0) >= filters.minRating);
  return list;
}

function applyWalletFiltersAndRender() {
  const filtered = getFilteredWallet();
  walletCountLabel.textContent = `${walletLeads.length} lead(s) na carteira`;

  if (walletView === "kanban") {
    renderKanban(filtered);
    return;
  }

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  if (currentPage > totalPages) currentPage = totalPages;
  const start = (currentPage - 1) * pageSize;
  const pageItems = filtered.slice(start, start + pageSize);

  renderLeadsTable(pageItems, filtered.length);
  renderPagination(totalPages);
}

function renderLeadsTable(leads, filteredTotal) {
  if (leads.length === 0) {
    const msg = filteredTotal === 0 && walletLeads.length > 0
      ? "Nenhum lead corresponde aos filtros aplicados."
      : "Sua carteira está vazia. Busque leads na aba Prospecção e salve os que interessarem.";
    leadsBody.innerHTML = `<tr><td colspan="5" class="empty-row">${msg}</td></tr>`;
    return;
  }
  leadsBody.innerHTML = leads.map((lead) => {
    const sc = scoreMeta(lead.score);
    return `
      <tr>
        <td>
          <div class="lead-info-primary">
            <span class="lead-name">${escapeHtml(lead.name)}</span>
            <span class="badge ${statusToClass(lead.status)}"><span class="badge-dot"></span>${escapeHtml(lead.status || "Novo")}</span>
          </div>
          <div class="lead-meta"><span class="score-pill score-${lead.score}">${sc.emoji} ${sc.label}</span></div>
        </td>
        <td>${escapeHtml(lead.niche || "")}<div class="lead-meta">${escapeHtml(lead.address || "")}</div></td>
        <td>${escapeHtml(lead.city || "—")}${lead.state ? `<div class="lead-meta">${escapeHtml(lead.state)}</div>` : ""}</td>
        <td><span class="mono-cell">${escapeHtml(lead.phone || "—")}</span><div class="lead-meta">${lead.website ? `<a href="${escapeHtml(lead.website)}" target="_blank" rel="noopener">Site ↗</a>` : "Sem site"}</div></td>
        <td class="actions-cell">
          <button class="btn-action whatsapp" data-msg="${lead.id}" title="Gerar abordagem"><i class="fa-brands fa-whatsapp"></i></button>
          <button class="btn-action" data-edit="${lead.id}" title="Editar"><i class="fa-solid fa-pen"></i></button>
          <button class="btn-delete" data-delete="${lead.id}" title="Excluir"><i class="fa-solid fa-trash"></i></button>
        </td>
      </tr>`;
  }).join("");

  leadsBody.querySelectorAll("[data-msg]").forEach((b) => b.addEventListener("click", () => {
    const lead = walletLeads.find((l) => l.id === b.dataset.msg);
    if (lead) openMessageModalFor(lead, lead.id);
  }));
  leadsBody.querySelectorAll("[data-edit]").forEach((b) => b.addEventListener("click", () => openEditLeadModal(b.dataset.edit)));
  leadsBody.querySelectorAll("[data-delete]").forEach((b) => b.addEventListener("click", () => handleDeleteLead(b.dataset.delete)));
}

function renderPagination(totalPages) {
  const container = $("pagination-controls");
  if (totalPages <= 1) { container.innerHTML = ""; return; }

  const buttons = [];
  const addBtn = (label, page, opts = {}) => buttons.push({ label, page, ...opts });

  addBtn('<i class="fa-solid fa-chevron-left"></i>', currentPage - 1, { disabled: currentPage === 1 });
  const windowStart = Math.max(1, currentPage - 2);
  const windowEnd = Math.min(totalPages, currentPage + 2);
  if (windowStart > 1) { addBtn("1", 1); if (windowStart > 2) addBtn("…", null, { disabled: true }); }
  for (let p = windowStart; p <= windowEnd; p++) addBtn(String(p), p, { active: p === currentPage });
  if (windowEnd < totalPages) { if (windowEnd < totalPages - 1) addBtn("…", null, { disabled: true }); addBtn(String(totalPages), totalPages); }
  addBtn('<i class="fa-solid fa-chevron-right"></i>', currentPage + 1, { disabled: currentPage === totalPages });

  container.innerHTML = buttons.map((b) =>
    `<button class="page-btn${b.active ? " active" : ""}" ${b.disabled ? "disabled" : ""} data-page="${b.page}">${b.label}</button>`
  ).join("");
  container.querySelectorAll("[data-page]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const page = Number(btn.dataset.page);
      if (!page) return;
      currentPage = page;
      applyWalletFiltersAndRender();
      $("view-leads").scrollIntoView({ behavior: "smooth", block: "start" });
    });
  });
}

// ============================== KANBAN (CARTEIRA) ==============================

function setWalletView(view) {
  walletView = view;
  document.querySelectorAll("#wallet-view-toggle .view-toggle-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.walletView === view);
  });
  $("wallet-list-view").classList.toggle("hidden", view !== "list");
  $("wallet-kanban-view").classList.toggle("hidden", view !== "kanban");
  applyWalletFiltersAndRender();
}

function renderKanban(leads) {
  const board = $("wallet-kanban-view");
  const byStatus = {};
  KANBAN_COLUMNS.forEach((s) => { byStatus[s] = []; });
  leads.forEach((l) => {
    const status = KANBAN_COLUMNS.includes(l.status) ? l.status : "Novo";
    byStatus[status].push(l);
  });

  board.innerHTML = KANBAN_COLUMNS.map((status) => {
    const items = byStatus[status];
    const cardsHtml = items.length
      ? items.map((lead) => kanbanCardHtml(lead)).join("")
      : `<div class="kanban-empty">Nenhum lead aqui</div>`;
    return `
      <div class="kanban-column" data-column-status="${escapeHtml(status)}">
        <div class="kanban-column-header">
          <span class="kanban-column-title"><span class="badge-dot" style="background:var(${STATUS_COLOR_VAR[status]})"></span>${escapeHtml(status)}</span>
          <span class="kanban-column-count">${items.length}</span>
        </div>
        <div class="kanban-cards" data-column-drop="${escapeHtml(status)}">${cardsHtml}</div>
      </div>`;
  }).join("");

  // Cartões: arrastar
  board.querySelectorAll(".kanban-card").forEach((card) => {
    card.addEventListener("dragstart", () => {
      draggedLeadId = card.dataset.leadId;
      card.classList.add("dragging");
    });
    card.addEventListener("dragend", () => {
      card.classList.remove("dragging");
      draggedLeadId = null;
    });
  });

  // Colunas: receber o drop
  board.querySelectorAll(".kanban-column").forEach((col) => {
    col.addEventListener("dragover", (e) => {
      e.preventDefault();
      col.classList.add("drag-over");
    });
    col.addEventListener("dragleave", () => col.classList.remove("drag-over"));
    col.addEventListener("drop", (e) => {
      e.preventDefault();
      col.classList.remove("drag-over");
      const newStatus = col.dataset.columnStatus;
      if (draggedLeadId && newStatus) handleKanbanStatusChange(draggedLeadId, newStatus);
    });
  });

  // Ações dos cartões (mensagem / editar)
  board.querySelectorAll("[data-kanban-msg]").forEach((b) => b.addEventListener("click", (e) => {
    e.stopPropagation();
    const lead = walletLeads.find((l) => l.id === b.dataset.kanbanMsg);
    if (lead) openMessageModalFor(lead, lead.id);
  }));
  board.querySelectorAll("[data-kanban-edit]").forEach((b) => b.addEventListener("click", (e) => {
    e.stopPropagation();
    openEditLeadModal(b.dataset.kanbanEdit);
  }));
}

function kanbanCardHtml(lead) {
  const sc = scoreMeta(lead.score);
  const ratingTxt = lead.rating ? `${lead.rating.toFixed ? lead.rating.toFixed(1) : lead.rating} ⭐` : "Sem avaliação";
  const phone = cleanPhone(lead.phone);
  return `
    <div class="kanban-card" draggable="true" data-lead-id="${lead.id}">
      <div class="kanban-card-name">${escapeHtml(lead.name)}</div>
      ${lead.niche ? `<div class="kanban-card-niche">${escapeHtml(lead.niche)}</div>` : ""}
      <div class="kanban-card-meta">
        <span class="score-pill score-${lead.score}">${sc.emoji} ${sc.label}</span> · ${escapeHtml(ratingTxt)}<br>
        ${escapeHtml(lead.address || "Endereço não informado")}
      </div>
      <div class="kanban-card-footer">
        <span class="mono-cell">${escapeHtml(lead.phone || "—")}</span>
        <div class="kanban-card-actions">
          ${phone ? `<button class="whatsapp" data-kanban-msg="${lead.id}" title="Gerar abordagem"><i class="fa-brands fa-whatsapp"></i></button>` : ""}
          <button data-kanban-edit="${lead.id}" title="Editar"><i class="fa-solid fa-pen"></i></button>
        </div>
      </div>
    </div>`;
}

async function handleKanbanStatusChange(leadId, newStatus) {
  const lead = walletLeads.find((l) => l.id === leadId);
  if (!lead || lead.status === newStatus) return;
  try {
    await db.collection("leads").doc(leadId).update({ status: newStatus });
    showToast(`${lead.name} movido para "${newStatus}".`, "success");
  } catch (err) {
    showToast("Erro ao mover lead: " + translateFirebaseError(err), "error");
  }
}

function openEditLeadModal(leadId) {
  const lead = walletLeads.find((l) => l.id === leadId);
  if (!lead) return;
  editingLeadId = leadId;
  $("detail-lead-name").textContent = lead.name;
  $("detail-status").value = lead.status || "Novo";
  $("detail-score").value = lead.score || "frio";
  $("detail-notes").value = lead.notes || "";
  $("detail-last-contact").textContent = lead.lastContactAt
    ? `Último contato: ${timeAgo(lead.lastContactAt)}`
    : "Ainda não contatado.";
  openModal($("lead-details-modal"));
}

async function saveLeadDetails() {
  if (!editingLeadId) return;
  const btn = $("btn-save-details");
  btn.disabled = true;
  try {
    await db.collection("leads").doc(editingLeadId).update({
      status: $("detail-status").value,
      score: $("detail-score").value,
      notes: $("detail-notes").value,
    });
    showToast("Lead atualizado.", "success");
    closeModal($("lead-details-modal"));
  } catch (err) {
    showToast("Erro ao salvar: " + translateFirebaseError(err), "error");
  } finally {
    btn.disabled = false;
  }
}

async function handleDeleteLeadFromModal() {
  if (!editingLeadId) return;
  const ok = await confirmDialog("Excluir lead", "Esta ação não pode ser desfeita. Deseja excluir este lead permanentemente?");
  if (!ok) return;
  await handleDeleteLead(editingLeadId, false);
  closeModal($("lead-details-modal"));
}

async function handleDeleteLead(leadId, askConfirm = true) {
  if (askConfirm) {
    const ok = await confirmDialog("Excluir lead", "Esta ação não pode ser desfeita. Deseja excluir este lead permanentemente?");
    if (!ok) return;
  }
  try {
    await db.collection("leads").doc(leadId).delete();
    showToast("Lead excluído.", "success");
  } catch (err) {
    showToast("Erro ao excluir: " + translateFirebaseError(err), "error");
  }
}

// ============================== IMAGENS DOS MODELOS ==============================
// O link wa.me só leva texto. Por isso as imagens vão num segundo passo:
// no celular pelo menu de compartilhar do aparelho (navigator.share com
// arquivos); no computador copiando a imagem para colar (Ctrl+V) na conversa
// aberta no WhatsApp Web/Desktop. As imagens ficam na coleção templateImages
// como data URL JPEG comprimida (o Firebase Storage exige o plano pago).

const MAX_TEMPLATE_IMAGES = 3;
const MAX_IMAGE_SIDE = 1280;
const MAX_IMAGE_DATAURL = 900000; // abaixo do limite de 1 MiB por documento
const imageCache = new Map();

function isSafeImageDataUrl(v) {
  return typeof v === "string" && /^data:image\/(jpeg|png|webp);base64,/.test(v);
}

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Não foi possível ler a imagem."));
    img.src = src;
  });
}

// Reduz para no máximo 1280 px e grava como JPEG, baixando a qualidade até
// caber no documento do Firestore.
async function compressImageFile(file) {
  if (!file.type.startsWith("image/")) throw new Error(`"${file.name}" não é uma imagem.`);
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImageElement(url);
    let side = MAX_IMAGE_SIDE;
    for (let attempt = 0; attempt < 6; attempt++) {
      const scale = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff"; // fundo branco para PNG transparente
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      for (const q of [0.85, 0.75, 0.65]) {
        const dataUrl = canvas.toDataURL("image/jpeg", q);
        if (dataUrl.length <= MAX_IMAGE_DATAURL) return dataUrl;
      }
      side = Math.round(side * 0.75);
    }
    throw new Error(`"${file.name}" é grande demais.`);
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function saveTemplateImages(files) {
  const ids = [];
  for (const file of files) {
    const dataUrl = await compressImageFile(file);
    const ref = await db.collection("templateImages").add({
      ownerUid: currentUser.uid,
      dataUrl,
      createdAt: firebase.firestore.FieldValue.serverTimestamp(),
    });
    imageCache.set(ref.id, dataUrl);
    ids.push(ref.id);
  }
  return ids;
}

async function getTemplateImage(id) {
  if (imageCache.has(id)) return imageCache.get(id);
  try {
    const snap = await db.collection("templateImages").doc(id).get();
    const dataUrl = snap.exists ? snap.data().dataUrl : null;
    const safe = isSafeImageDataUrl(dataUrl) ? dataUrl : null;
    imageCache.set(id, safe);
    return safe;
  } catch (err) {
    console.warn("Não foi possível carregar a imagem do modelo:", err);
    return null;
  }
}

async function deleteTemplateImageDocs(ids) {
  for (const id of ids || []) {
    try {
      await db.collection("templateImages").doc(id).delete();
    } catch (err) {
      console.warn("Não foi possível apagar a imagem:", err);
    }
    imageCache.delete(id);
  }
}

function dataUrlToBlob(dataUrl) {
  const [head, b64] = dataUrl.split(",");
  const mime = head.match(/data:([^;]+)/)[1];
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

// A área de transferência dos navegadores só aceita imagem em PNG.
async function dataUrlToPngBlob(dataUrl) {
  const img = await loadImageElement(dataUrl);
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  canvas.getContext("2d").drawImage(img, 0, 0);
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Falha ao converter a imagem."))), "image/png");
  });
}

function canShareFiles() {
  try {
    if (!navigator.canShare) return false;
    const probe = new File([new Uint8Array([0])], "teste.jpg", { type: "image/jpeg" });
    return navigator.canShare({ files: [probe] });
  } catch {
    return false;
  }
}

// Celular/tablet com menu de compartilhar → compartilha; computador → copiar e colar.
function useShareForImages() {
  return canShareFiles() && window.matchMedia("(pointer: coarse)").matches;
}

function canCopyImages() {
  return !!(navigator.clipboard && window.ClipboardItem && navigator.clipboard.write);
}

// ============================== MENSAGENS ==============================

function openMessageModalFor(lead, savedLeadId) {
  const select = $("modal-template-select");
  const textarea = $("generated-message");
  const whatsBtn = $("btn-send-whatsapp");
  const imagesBox = $("message-images-box");
  const imagesWrap = $("message-images");
  const imagesHelp = $("message-images-help");
  const sendImagesBtn = $("btn-send-images");
  $("message-lead-name").textContent = lead.name;
  let currentImages = []; // data URLs do modelo selecionado
  let firstImagePng = null; // PNG da 1ª imagem já pronto, para o "Enviar WhatsApp" copiar na hora
  let renderToken = 0;
  const WHATS_LABEL = '<i class="fa-brands fa-whatsapp"></i> Enviar WhatsApp';
  const whatsHref = () => `https://wa.me/55${cleanPhone(lead.phone)}?text=${encodeURIComponent(textarea.value)}`;

  const templates = sortTemplatesByName(currentUserProfile?.templates || []);
  select.innerHTML = templates.map((t, i) => `<option value="${i}">${escapeHtml(t.name)}</option>`).join("");

  const buildMessage = () => {
    const tpl = templates[Number(select.value)];
    if (!tpl) return "";
    return tpl.content
      .replace(/{empresa}|{nome}/gi, lead.name || "")
      .replace(/\[nome d[ao] (?:locadora|empresa|loja)\]/gi, lead.name || "")
      .replace(/{nicho}/g, lead.niche || "")
      .replace(/{cidade}/g, lead.city || (lead.address || "").split(",")[0] || "")
      .replace(/{bairro}/g, lead.neighborhood || "");
  };

  const refresh = () => {
    textarea.value = buildMessage();
    const phone = cleanPhone(lead.phone);
    if (phone) {
      whatsBtn.href = whatsHref();
      whatsBtn.classList.remove("hidden");
    } else {
      whatsBtn.classList.add("hidden");
    }
    renderImages();
  };

  const renderImages = async () => {
    const token = ++renderToken;
    const tpl = templates[Number(select.value)];
    const ids = (tpl?.imageIds || []).slice(0, MAX_TEMPLATE_IMAGES);
    currentImages = [];
    firstImagePng = null;
    whatsBtn.innerHTML = WHATS_LABEL;
    imagesWrap.innerHTML = "";
    imagesHelp.innerHTML = "";
    sendImagesBtn.classList.add("hidden");
    if (!ids.length) { imagesBox.classList.add("hidden"); return; }

    imagesBox.classList.remove("hidden");
    imagesWrap.innerHTML = `<span class="muted small">Carregando imagens…</span>`;
    const urls = (await Promise.all(ids.map(getTemplateImage))).filter(Boolean);
    if (token !== renderToken) return; // trocou de modelo enquanto carregava
    currentImages = urls;
    if (!urls.length) {
      imagesWrap.innerHTML = `<span class="muted small">As imagens deste modelo não foram encontradas.</span>`;
      return;
    }

    const share = useShareForImages();
    const copy = !share && canCopyImages();
    imagesWrap.innerHTML = urls.map((u, i) => `
      <div class="msg-image">
        <img src="${u}" alt="Imagem ${i + 1}">
        ${copy ? `<button type="button" class="btn-secondary" data-copy-img="${i}"><i class="fa-regular fa-copy"></i> Copiar imagem${urls.length > 1 ? " " + (i + 1) : ""}</button>` : ""}
      </div>`).join("");

    const phone = cleanPhone(lead.phone);
    const steps = [];
    if (share) {
      steps.push(phone ? "Toque em <strong>Enviar WhatsApp</strong> e mande o texto." : "Copie o texto e mande para o cliente.");
      steps.push(`Volte aqui, toque em <strong>Enviar imagens</strong>, escolha o WhatsApp e a conversa com <strong>${escapeHtml(lead.name)}</strong> (fica no topo da lista).`);
      sendImagesBtn.classList.remove("hidden");
    } else if (copy && phone) {
      // O "Enviar WhatsApp" copia a 1ª imagem antes de abrir a conversa.
      firstImagePng = dataUrlToPngBlob(urls[0]);
      firstImagePng.catch(() => {});
      whatsBtn.innerHTML = '<i class="fa-brands fa-whatsapp"></i> Enviar WhatsApp + imagem';
      steps.push("Clique em <strong>Enviar WhatsApp + imagem</strong> (a imagem já vai copiada).");
      steps.push("Na conversa, aperte <strong>Enter</strong> para mandar o texto.");
      steps.push("Aperte <strong>Ctrl+V</strong> para colar a imagem e <strong>Enter</strong> para enviar.");
      if (urls.length > 1) steps.push("Para as outras imagens, volte aqui, clique em <strong>Copiar imagem 2</strong> (ou 3) e cole com Ctrl+V.");
    } else if (copy) {
      steps.push("Copie o texto e mande para o cliente.");
      steps.push("Clique em <strong>Copiar imagem</strong> e, na conversa, aperte <strong>Ctrl+V</strong> e envie.");
    } else {
      steps.push("Este navegador não envia imagens automaticamente. Toque e segure (ou clique com o botão direito) na imagem para salvar e anexe no WhatsApp.");
    }
    imagesHelp.innerHTML = steps.map((s) => `<li>${s}</li>`).join("");

    imagesWrap.querySelectorAll("[data-copy-img]").forEach((b) => {
      b.addEventListener("click", async () => {
        try {
          const png = await dataUrlToPngBlob(urls[Number(b.dataset.copyImg)]);
          await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
          showToast("Imagem copiada! Agora cole (Ctrl+V) na conversa do WhatsApp.", "success");
          logMessageSent(savedLeadId, lead, templates[Number(select.value)]?.name || "Personalizado", textarea.value, "imagem");
        } catch (err) {
          console.warn(err);
          showToast("Não foi possível copiar a imagem. Clique com o botão direito nela e escolha \"Copiar imagem\".", "warning");
        }
      });
    });
  };

  sendImagesBtn.onclick = async () => {
    if (!currentImages.length) return;
    const files = currentImages.map((u, i) => {
      const blob = dataUrlToBlob(u);
      const ext = blob.type === "image/png" ? "png" : "jpg";
      return new File([blob], `imagem-${i + 1}.${ext}`, { type: blob.type });
    });
    try {
      await navigator.share({ files });
      logMessageSent(savedLeadId, lead, templates[Number(select.value)]?.name || "Personalizado", textarea.value, "imagem");
    } catch (err) {
      if (err?.name !== "AbortError") {
        console.warn(err);
        showToast("Não foi possível compartilhar as imagens neste aparelho.", "warning");
      }
    }
  };

  select.onchange = refresh;
  refresh();

  $("copy-message").onclick = async () => {
    try {
      await navigator.clipboard.writeText(textarea.value);
      showToast("Mensagem copiada!", "success");
      logMessageSent(savedLeadId, lead, templates[Number(select.value)]?.name || "Personalizado", textarea.value, "copy");
    } catch {
      showToast("Não foi possível copiar automaticamente. Selecione e copie manualmente.", "warning");
    }
  };
  whatsBtn.onclick = async (e) => {
    const tplName = templates[Number(select.value)]?.name || "Personalizado";
    const href = whatsHref(); // pega também o que foi alterado na caixa de texto
    whatsBtn.href = href;
    if (!firstImagePng) {
      logMessageSent(savedLeadId, lead, tplName, textarea.value, "whatsapp");
      return; // sem imagem: o link abre normalmente
    }
    // Com imagem: copia ANTES de abrir a conversa (a cópia falha se a aba
    // nova já tiver tomado o foco) e só depois abre o WhatsApp.
    e.preventDefault();
    let copied = false;
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": firstImagePng })]);
      copied = true;
    } catch (err) {
      console.warn("Não foi possível copiar a imagem:", err);
    }
    window.open(href, "_blank", "noopener");
    if (copied) {
      showToast("Imagem copiada! Na conversa: Enter manda o texto; depois Ctrl+V cola a imagem.", "success", 9000);
    } else {
      showToast("O texto foi aberto, mas a imagem não pôde ser copiada. Volte aqui e use \"Copiar imagem\".", "warning", 9000);
    }
    logMessageSent(savedLeadId, lead, tplName, textarea.value, copied ? "imagem" : "whatsapp");
  };
  textarea.oninput = () => { if (cleanPhone(lead.phone)) whatsBtn.href = whatsHref(); };

  openModal($("message-modal"));
}

async function logMessageSent(savedLeadId, lead, templateName, message, channel) {
  if (!currentUser) return;
  try {
    await db.collection("messageLog").add({
      ownerUid: currentUser.uid,
      leadId: savedLeadId || null,
      leadName: lead.name,
      phone: lead.phone || "",
      templateName,
      channel,
      createdAt: firebase.firestore.FieldValue.serverTimestamp(),
    });
    if (savedLeadId) {
      const lead2 = walletLeads.find((l) => l.id === savedLeadId);
      const updates = { lastContactAt: firebase.firestore.FieldValue.serverTimestamp() };
      if (lead2 && lead2.status === "Novo") updates.status = "Contatado";
      await db.collection("leads").doc(savedLeadId).update(updates);
    }
  } catch (err) {
    console.warn("Falha ao registrar histórico de mensagem:", err);
  }
}

function renderMessagesView() {
  const total = messageLog.length;
  const weekCount = messageLog.filter((m) => isWithinDays(m.createdAt, 7)).length;
  const freq = {};
  messageLog.forEach((m) => { freq[m.templateName] = (freq[m.templateName] || 0) + 1; });
  const top = Object.entries(freq).sort((a, b) => b[1] - a[1])[0];

  $("msg-kpi-total").textContent = total;
  $("msg-kpi-week").textContent = weekCount;
  $("msg-kpi-top-template").textContent = top ? top[0] : "—";

  const body = $("messages-history-body");
  if (total === 0) {
    body.innerHTML = `<tr><td colspan="4" class="empty-row">Nenhuma mensagem registrada ainda.</td></tr>`;
    return;
  }
  body.innerHTML = messageLog.slice(0, 100).map((m) => `
    <tr>
      <td>${escapeHtml(m.leadName)}</td>
      <td>${escapeHtml(m.templateName || "—")}</td>
      <td>${formatDateShort(m.createdAt)}</td>
      <td>${m.channel === "whatsapp" ? '<i class="fa-brands fa-whatsapp" style="color:var(--whatsapp)"></i> WhatsApp' : m.channel === "imagem" ? '<i class="fa-regular fa-image"></i> Imagem' : '<i class="fa-regular fa-copy"></i> Copiado'}</td>
    </tr>`).join("");
}

// ============================== TEMPLATES ==============================

// Modelo aberto para edição (só um por vez) e o rascunho do que já foi
// digitado — a lista é redesenhada a cada mudança no perfil (ex.: ao
// adicionar uma imagem), e o rascunho evita perder o texto em edição.
let editingTemplateId = null;
let editingDraft = null;

const templateEditModal = $("template-edit-modal");
const templateEditBody = $("template-edit-body");

function captureEditingDraft() {
  if (!editingTemplateId) return;
  const nameEl = templateEditBody.querySelector("[data-edit-name]");
  const contentEl = templateEditBody.querySelector("[data-edit-content]");
  if (nameEl && contentEl) editingDraft = { name: nameEl.value, content: contentEl.value };
}

function openTemplateEdit(tplId) {
  editingTemplateId = tplId;
  editingDraft = null;
  templateEditBody.innerHTML = "";
  renderTemplatesList();
  openModal(templateEditModal);
  const nameEl = templateEditBody.querySelector("[data-edit-name]");
  if (nameEl) nameEl.focus();
}

function closeTemplateEdit() {
  editingTemplateId = null;
  editingDraft = null;
  templateEditBody.innerHTML = "";
  closeModal(templateEditModal);
  renderTemplatesList();
}

// Miniaturas das imagens do modelo; na edição ganham o × e o "+ Imagem".
function templateThumbsHtml(tpl, editing) {
  const ids = tpl.imageIds || [];
  return `
        <div class="tpl-thumbs">
          ${ids.map((imgId) => `
            <div class="tpl-thumb" data-thumb="${escapeHtml(imgId)}">
              ${editing ? `<button type="button" class="tpl-thumb-del" title="Remover imagem" data-del-img="${escapeHtml(imgId)}" data-tpl="${escapeHtml(tpl.id)}">&times;</button>` : ""}
            </div>`).join("")}
          ${editing && ids.length < MAX_TEMPLATE_IMAGES ? `
            <label class="tpl-add-img" title="Adicionar imagem">
              <span><i class="fa-regular fa-image"></i><br>+ Imagem</span>
              <input type="file" accept="image/*" multiple data-add-img="${escapeHtml(tpl.id)}">
            </label>` : ""}
        </div>`;
}

function loadThumbs(root) {
  root.querySelectorAll("[data-thumb]").forEach(async (el) => {
    const url = await getTemplateImage(el.dataset.thumb);
    if (url && !el.querySelector("img")) el.insertAdjacentHTML("afterbegin", `<img src="${url}" alt="">`);
  });
}

// Formulário de edição na janela sobreposta (redesenhado a cada mudança
// no perfil, mantendo o rascunho do texto já digitado).
function renderTemplateEditModal(templates) {
  const tpl = templates.find((t) => t.id === editingTemplateId);
  if (!tpl) {
    if (!templateEditModal.classList.contains("hidden")) closeModal(templateEditModal);
    templateEditBody.innerHTML = "";
    return;
  }
  const name = editingDraft ? editingDraft.name : tpl.name;
  const content = editingDraft ? editingDraft.content : tpl.content;
  templateEditBody.innerHTML = `
      <div class="tpl-edit">
        <label class="tpl-edit-label">Título</label>
        <input type="text" data-edit-name value="${escapeHtml(name)}" class="template-name-input">
        <label class="tpl-edit-label">Texto <span class="muted small">— variáveis: {nome} ou {empresa}, {nicho}, {cidade}, {bairro}</span></label>
        <textarea data-edit-content rows="12">${escapeHtml(content)}</textarea>
        <label class="tpl-edit-label">Imagens <span class="muted small">— até ${MAX_TEMPLATE_IMAGES}; o × remove na hora</span></label>
        ${templateThumbsHtml(tpl, true)}
        <div class="tpl-edit-actions">
          <button type="button" class="btn-primary" data-save-edit="${escapeHtml(tpl.id)}"><i class="fa-solid fa-check"></i> Salvar alterações</button>
          <button type="button" class="btn-outline" data-cancel-edit>Cancelar</button>
        </div>
      </div>`;
  templateEditBody.querySelector("[data-cancel-edit]").addEventListener("click", closeTemplateEdit);
  templateEditBody.querySelector("[data-save-edit]").addEventListener("click", (e) =>
    saveTemplateEdit(tpl.id, e.currentTarget));
  templateEditBody.querySelectorAll("[data-del-img]").forEach((b) => {
    b.addEventListener("click", () => removeTemplateImage(b.dataset.tpl, b.dataset.delImg));
  });
  templateEditBody.querySelectorAll("[data-add-img]").forEach((input) => {
    input.addEventListener("change", () => {
      const files = Array.from(input.files || []);
      input.value = "";
      if (files.length) addImagesToTemplate(input.dataset.addImg, files);
    });
  });
  loadThumbs(templateEditBody);
}

// Modelos em ordem alfabética pelo título (Pet-02 antes de Pet-10; ignora maiúsculas e acentos).
function sortTemplatesByName(list) {
  return [...list].sort((a, b) =>
    String(a.name || "").localeCompare(String(b.name || ""), "pt-BR", { numeric: true, sensitivity: "base" }));
}

function renderTemplatesList() {
  if (!currentUserProfile) return;
  const templates = sortTemplatesByName(currentUserProfile.templates || []);
  captureEditingDraft();
  if (editingTemplateId && !templates.some((t) => t.id === editingTemplateId)) {
    editingTemplateId = null;
    editingDraft = null;
  }
  templatesList.innerHTML = templates.map((tpl) => {
    const ids = tpl.imageIds || [];
    const editing = tpl.id === editingTemplateId;
    return `
    <li class="template-item${editing ? " is-editing" : ""}">
      <div>
        <div class="template-item-name">${escapeHtml(tpl.name)}</div>
        <div class="template-item-preview">${escapeHtml(tpl.content)}</div>
        ${ids.length ? templateThumbsHtml(tpl, false) : ""}
      </div>
      <div class="template-actions">
        <button data-edit-template="${escapeHtml(tpl.id)}"><i class="fa-solid fa-pen"></i> Editar</button>
        <button class="danger" data-del-template="${escapeHtml(tpl.id)}">Excluir</button>
      </div>
    </li>`;
  }).join("");

  templatesList.querySelectorAll("[data-edit-template]").forEach((b) => {
    b.addEventListener("click", () => openTemplateEdit(b.dataset.editTemplate));
  });
  templatesList.querySelectorAll("[data-del-template]").forEach((b) => {
    b.addEventListener("click", () => deleteTemplate(b.dataset.delTemplate));
  });
  loadThumbs(templatesList);
  renderTemplateEditModal(templates);
}

// Prévia das imagens escolhidas no formulário de novo modelo.
function renderNewTemplateImagesPreview() {
  const input = $("new-template-images");
  const wrap = $("new-template-images-preview");
  wrap.querySelectorAll("img").forEach((img) => URL.revokeObjectURL(img.src));
  const files = Array.from(input.files || []).slice(0, MAX_TEMPLATE_IMAGES);
  wrap.innerHTML = files.map((f) => `<div class="tpl-thumb"><img src="${URL.createObjectURL(f)}" alt=""></div>`).join("");
  if ((input.files || []).length > MAX_TEMPLATE_IMAGES) {
    showToast(`Só as ${MAX_TEMPLATE_IMAGES} primeiras imagens serão usadas.`, "warning");
  }
}

async function addTemplate(name, content, files = []) {
  if (!name.trim() || !content.trim()) {
    showToast("Preencha nome e conteúdo do modelo.", "error");
    return false;
  }
  let imageIds = [];
  try {
    if (files.length) {
      showToast("Preparando as imagens…", "info");
      imageIds = await saveTemplateImages(files.slice(0, MAX_TEMPLATE_IMAGES));
    }
    const tpl = { id: `tpl_${Date.now()}`, name: name.trim(), content: content.trim() };
    if (imageIds.length) tpl.imageIds = imageIds;
    const newTemplates = [...(currentUserProfile.templates || []), tpl];
    await db.collection("users").doc(currentUser.uid).update({ templates: newTemplates });
    showToast("Modelo adicionado.", "success");
    return true;
  } catch (err) {
    await deleteTemplateImageDocs(imageIds);
    showToast("Erro ao salvar modelo: " + (err?.code ? translateFirebaseError(err) : err?.message || "erro inesperado."), "error");
    return false;
  }
}

async function saveTemplateEdit(tplId, btn) {
  const name = (templateEditBody.querySelector("[data-edit-name]")?.value || "").trim();
  const content = (templateEditBody.querySelector("[data-edit-content]")?.value || "").trim();
  if (!name || !content) {
    showToast("Preencha o título e o texto do modelo.", "error");
    return;
  }
  const templates = currentUserProfile.templates || [];
  const newTemplates = templates.map((t) => (t.id === tplId ? { ...t, name, content } : t));
  btn.disabled = true;
  try {
    // Fecha a edição antes de gravar: o redesenho disparado pelo perfil já
    // mostra o modelo atualizado em modo leitura.
    editingTemplateId = null;
    editingDraft = null;
    closeModal(templateEditModal);
    await db.collection("users").doc(currentUser.uid).update({ templates: newTemplates });
    showToast("Modelo atualizado.", "success");
  } catch (err) {
    editingTemplateId = tplId;
    editingDraft = { name, content };
    btn.disabled = false;
    openModal(templateEditModal);
    showToast("Erro ao salvar o modelo: " + translateFirebaseError(err), "error");
  }
  renderTemplatesList();
}

async function addImagesToTemplate(tplId, files) {
  const templates = currentUserProfile.templates || [];
  const tpl = templates.find((t) => t.id === tplId);
  if (!tpl) return;
  const room = MAX_TEMPLATE_IMAGES - (tpl.imageIds || []).length;
  if (room <= 0) {
    showToast(`Cada modelo aceita até ${MAX_TEMPLATE_IMAGES} imagens.`, "warning");
    return;
  }
  if (files.length > room) showToast(`Só cabem mais ${room} imagem(ns) neste modelo.`, "warning");
  let ids = [];
  try {
    showToast("Preparando as imagens…", "info");
    ids = await saveTemplateImages(files.slice(0, room));
    const newTemplates = templates.map((t) => (t.id === tplId ? { ...t, imageIds: [...(t.imageIds || []), ...ids] } : t));
    await db.collection("users").doc(currentUser.uid).update({ templates: newTemplates });
    showToast("Imagem adicionada ao modelo.", "success");
  } catch (err) {
    await deleteTemplateImageDocs(ids);
    showToast("Erro ao adicionar imagem: " + (err?.code ? translateFirebaseError(err) : err?.message || "erro inesperado."), "error");
  }
}

async function removeTemplateImage(tplId, imgId) {
  const templates = currentUserProfile.templates || [];
  const newTemplates = templates.map((t) => (t.id === tplId ? { ...t, imageIds: (t.imageIds || []).filter((i) => i !== imgId) } : t));
  try {
    await db.collection("users").doc(currentUser.uid).update({ templates: newTemplates });
    await deleteTemplateImageDocs([imgId]);
    showToast("Imagem removida.", "success");
  } catch (err) {
    showToast("Erro ao remover imagem: " + translateFirebaseError(err), "error");
  }
}

async function deleteTemplate(id) {
  const templates = currentUserProfile.templates || [];
  if (templates.length <= 1) {
    showToast("Mantenha ao menos um modelo de mensagem.", "warning");
    return;
  }
  const newTemplates = templates.filter((t) => t.id !== id);
  const removed = templates.find((t) => t.id === id);
  try {
    await db.collection("users").doc(currentUser.uid).update({ templates: newTemplates });
    await deleteTemplateImageDocs(removed?.imageIds);
    showToast("Modelo excluído.", "success");
  } catch (err) {
    showToast("Erro ao excluir modelo: " + translateFirebaseError(err), "error");
  }
}

// ============================== ADMINISTRAÇÃO ==============================

async function handleAdminAddSelfCredits() {
  const btn = $("btn-admin-add-self-leads");
  btn.disabled = true;
  const AMOUNT = 10;
  try {
    const userRef = db.collection("users").doc(currentUser.uid);
    const newBalance = await db.runTransaction(async (tx) => {
      const snap = await tx.get(userRef);
      const updated = (snap.data().credits || 0) + AMOUNT;
      tx.update(userRef, { credits: updated });
      return updated;
    });
    writeAuditLog({
      action: "admin_self_add", performedByEmail: currentUserProfile.email,
      targetUid: currentUser.uid, targetEmail: currentUserProfile.email,
      amount: AMOUNT, balanceAfter: newBalance,
    });
    setValidationMsg($("admin-self-msg"), `+10 créditos adicionados. Novo saldo: ${newBalance}.`, "success");
    showToast("Créditos adicionados ao seu saldo.", "success");
  } catch (err) {
    setValidationMsg($("admin-self-msg"), translateFirebaseError(err), "error");
  } finally {
    btn.disabled = false;
  }
}

async function handleAdminResetSelfBalance() {
  const ok = await confirmDialog("Zerar saldo", "Deseja realmente zerar o seu próprio saldo de créditos?");
  if (!ok) return;
  try {
    await db.collection("users").doc(currentUser.uid).update({ credits: 0 });
    writeAuditLog({
      action: "admin_self_reset", performedByEmail: currentUserProfile.email,
      targetUid: currentUser.uid, targetEmail: currentUserProfile.email,
      amount: 0, balanceAfter: 0,
    });
    setValidationMsg($("admin-self-msg"), "Saldo zerado.", "success");
  } catch (err) {
    setValidationMsg($("admin-self-msg"), translateFirebaseError(err), "error");
  }
}

async function handleAdminAddCredits() {
  const email = normalizeEmail($("admin-user-email").value);
  const qty = parseInt($("admin-credits-qty").value, 10);
  if (!email || !Number.isFinite(qty) || qty <= 0 || qty > 5000) {
    setValidationMsg($("admin-credits-msg"), "Preencha um e-mail e uma quantidade válida (1 a 5000).", "error");
    return;
  }
  const btn = $("btn-admin-add-credits");
  btn.disabled = true;
  try {
    const query = await db.collection("users").where("email", "==", email).limit(1).get();
    if (query.empty) {
      throw { code: "not-found" };
    }
    const targetRef = query.docs[0].ref;
    const newBalance = await db.runTransaction(async (tx) => {
      const snap = await tx.get(targetRef);
      const updated = (snap.data().credits || 0) + qty;
      tx.update(targetRef, { credits: updated });
      return updated;
    });
    writeAuditLog({
      action: "admin_add_credits", performedByEmail: currentUserProfile.email,
      targetUid: targetRef.id, targetEmail: email,
      amount: qty, balanceAfter: newBalance,
    });
    setValidationMsg($("admin-credits-msg"), `${qty} créditos adicionados a ${email}. Novo saldo: ${newBalance}.`, "success");
    $("admin-user-email").value = "";
    $("admin-credits-qty").value = "";
  } catch (err) {
    setValidationMsg($("admin-credits-msg"), translateFirebaseError(err), "error");
  } finally {
    btn.disabled = false;
  }
}

async function handleAdminPromote() {
  const email = normalizeEmail($("admin-promote-email").value);
  if (!email) {
    setValidationMsg($("admin-promote-msg"), "Informe o e-mail do usuário.", "error");
    return;
  }
  const btn = $("btn-promote-to-admin");
  btn.disabled = true;
  try {
    const query = await db.collection("users").where("email", "==", email).limit(1).get();
    if (query.empty) {
      throw { code: "not-found" };
    }
    const targetRef = query.docs[0].ref;
    await targetRef.update({ isAdmin: true });
    writeAuditLog({
      action: "admin_promote", performedByEmail: currentUserProfile.email,
      targetUid: targetRef.id, targetEmail: email, amount: 0, balanceAfter: null,
    });
    setValidationMsg($("admin-promote-msg"), `✅ ${email} agora é superadministrador.`, "success");
    $("admin-promote-email").value = "";
  } catch (err) {
    setValidationMsg($("admin-promote-msg"), translateFirebaseError(err), "error");
  } finally {
    btn.disabled = false;
  }
}

async function handleAdminUpdateMaxLeads() {
  const value = parseInt($("admin-max-leads").value, 10);
  if (!Number.isFinite(value) || value < 1 || value > 500) {
    setValidationMsg($("admin-max-leads-msg"), "Informe um valor entre 1 e 500.", "error");
    return;
  }
  const btn = $("btn-admin-update-max-leads");
  btn.disabled = true;
  try {
    await db.collection("config").doc("global").set(
      { maxLeadsPerSearch: value, maxResultsPerPage: value },
      { merge: true }
    );
    writeAuditLog({
      action: "admin_update_config", performedByEmail: currentUserProfile.email,
      targetUid: null, targetEmail: null, amount: value, balanceAfter: null,
      details: { field: "maxLeadsPerSearch" },
    });
    setValidationMsg($("admin-max-leads-msg"), `Limite atualizado para ${value} leads por busca.`, "success");
  } catch (err) {
    setValidationMsg($("admin-max-leads-msg"), translateFirebaseError(err), "error");
  } finally {
    btn.disabled = false;
  }
}

// ============================== DASHBOARD / GRÁFICOS ==============================

function getThemeChartColors() {
  const styles = getComputedStyle(document.documentElement);
  return {
    text: styles.getPropertyValue("--text-muted").trim() || "#9aa3bd",
    grid: styles.getPropertyValue("--line").trim() || "#1b2740",
    gold: styles.getPropertyValue("--gold-500").trim() || "#d4af6a",
    teal: styles.getPropertyValue("--teal-400").trim() || "#2dd4bf",
    statuses: {
      Novo: styles.getPropertyValue("--status-novo").trim(),
      Contatado: styles.getPropertyValue("--status-contatado").trim(),
      Interessado: styles.getPropertyValue("--status-interessado").trim(),
      "Negociação": styles.getPropertyValue("--status-negociacao").trim(),
      Convertido: styles.getPropertyValue("--status-convertido").trim(),
      "Não interessado": styles.getPropertyValue("--status-nao-interessado").trim(),
      "Telefone sem WhatsApp": styles.getPropertyValue("--status-tel-sem-wpp").trim(),
    },
  };
}

function renderDashboardKpis() {
  $("kpi-total").textContent = walletLeads.length;
  $("kpi-hot").textContent = walletLeads.filter((l) => l.score === "quente").length;
  $("kpi-converted").textContent = walletLeads.filter((l) => l.status === "Convertido").length;
  $("kpi-messages-week").textContent = messageLog.filter((m) => isWithinDays(m.createdAt, 7)).length;
}

function renderDashboardRecent() {
  const recent = walletLeads.slice(0, 5);
  const body = $("dashboard-recent-body");
  if (recent.length === 0) {
    body.innerHTML = `<tr><td colspan="6" class="empty-row">Nenhum lead ainda.</td></tr>`;
    return;
  }
  body.innerHTML = recent.map((l) => {
    const sc = scoreMeta(l.score);
    return `<tr>
      <td>${escapeHtml(l.name)}</td>
      <td>${escapeHtml(l.niche || "")}</td>
      <td>${escapeHtml(l.city || "—")}</td>
      <td><span class="score-pill score-${l.score}">${sc.emoji} ${sc.label}</span></td>
      <td><span class="badge ${statusToClass(l.status)}"><span class="badge-dot"></span>${escapeHtml(l.status || "Novo")}</span></td>
      <td class="muted small">${timeAgo(l.createdAt)}</td>
    </tr>`;
  }).join("");
}

function renderCharts() {
  if (typeof Chart === "undefined") return;
  const colors = getThemeChartColors();

  const statusCounts = {};
  walletLeads.forEach((l) => { const s = l.status || "Novo"; statusCounts[s] = (statusCounts[s] || 0) + 1; });
  const statusLabels = Object.keys(statusCounts);
  const statusCtx = $("chart-status");
  if (charts.status) charts.status.destroy();
  if (statusCtx) {
    charts.status = new Chart(statusCtx, {
      type: "doughnut",
      data: {
        labels: statusLabels.length ? statusLabels : ["Sem dados"],
        datasets: [{
          data: statusLabels.length ? statusLabels.map((s) => statusCounts[s]) : [1],
          backgroundColor: statusLabels.length ? statusLabels.map((s) => colors.statuses[s] || colors.teal) : [colors.grid],
          borderWidth: 0,
        }],
      },
      options: {
        plugins: { legend: { position: "bottom", labels: { color: colors.text, boxWidth: 10, font: { size: 11 } } } },
        cutout: "65%",
      },
    });
  }

  const nicheCounts = {};
  walletLeads.forEach((l) => { if (l.niche) nicheCounts[l.niche] = (nicheCounts[l.niche] || 0) + 1; });
  const topNiches = Object.entries(nicheCounts).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const nicheCtx = $("chart-niche");
  if (charts.niche) charts.niche.destroy();
  if (nicheCtx) {
    charts.niche = new Chart(nicheCtx, {
      type: "bar",
      data: {
        labels: topNiches.length ? topNiches.map((n) => n[0]) : ["Sem dados"],
        datasets: [{
          data: topNiches.length ? topNiches.map((n) => n[1]) : [0],
          backgroundColor: colors.gold,
          borderRadius: 6,
          maxBarThickness: 36,
        }],
      },
      options: {
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { color: colors.text, font: { size: 11 } }, grid: { display: false } },
          y: { ticks: { color: colors.text, precision: 0 }, grid: { color: colors.grid } },
        },
      },
    });
  }
}

function renderDashboard() {
  if (!currentUser) return;
  renderDashboardKpis();
  renderDashboardRecent();
  renderCharts();
}

// ============================== EXPORTAÇÃO ==============================

function exportSearchResultsToCSV() {
  if (currentSearchLeads.length === 0) return showToast("Nenhum dado para exportar.", "error");
  const headers = ["Nome", "Nicho", "Endereço", "Telefone", "Site", "Avaliação", "Score"];
  const rows = currentSearchLeads.map((l) => [l.name, l.niche, l.address, l.phone, l.website || "", l.rating || "", l.score]
    .map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(","));
  const csv = "\uFEFF" + headers.join(",") + "\r\n" + rows.join("\r\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `leads_${Date.now()}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

function exportSearchResultsToXLSX() {
  if (currentSearchLeads.length === 0) return showToast("Nenhum dado para exportar.", "error");
  const data = currentSearchLeads.map((l) => ({
    Nome: l.name, Nicho: l.niche, Endereço: l.address, Telefone: l.phone,
    Site: l.website || "", Avaliação: l.rating || "", Avaliações: l.reviewCount || 0, Score: l.score,
  }));
  const ws = XLSX.utils.json_to_sheet(data);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Leads");
  XLSX.writeFile(wb, `leads_${Date.now()}.xlsx`);
}

// Exporta a carteira com os filtros da tela (busca, bairro, status, score, nicho, avaliação).
function exportWalletToXLSX() {
  const list = getFilteredWallet();
  if (list.length === 0) return showToast("Nenhum lead na carteira com esses filtros.", "error");
  const fmtData = (v) => {
    const d = v && typeof v.toDate === "function" ? v.toDate() : (v ? new Date(v) : null);
    return d && !isNaN(d) ? d.toLocaleDateString("pt-BR") : "";
  };
  const data = list.map((l) => ({
    Nome: l.name || "", Nicho: l.niche || "", Cidade: l.city || "", Estado: l.state || "",
    Bairro: l.neighborhood || "", Endereço: l.address || "", Telefone: l.phone || "",
    "E-mail": l.email || "", Site: l.website || "", Avaliação: l.rating ?? "",
    Avaliações: l.reviewCount || 0, Score: l.score || "", Status: l.status || "",
    Observações: l.notes || "", "Último contato": fmtData(l.lastContactAt),
    "Link Google Maps": l.cid ? `https://maps.google.com/?cid=${l.cid}` : "",
    Origem: l.source || "", "Data de entrada": fmtData(l.createdAt),
  }));
  const ws = XLSX.utils.json_to_sheet(data);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Leads");
  const hoje = new Date().toISOString().slice(0, 10);
  XLSX.writeFile(wb, `carteira_leads_${hoje}.xlsx`);
  showToast(`${list.length} lead(s) exportado(s).`, "success");
}

// ============================== EVENT LISTENERS ==============================

function setupEventListeners() {
  $("login-form").addEventListener("submit", handleLogin);
  $("register-form").addEventListener("submit", handleRegister);
  $("forgot-form").addEventListener("submit", handleForgot);
  $("link-register").onclick = (e) => { e.preventDefault(); toggleAuth("register"); };
  $("link-login-reg").onclick = (e) => { e.preventDefault(); toggleAuth("login"); };
  $("link-forgot").onclick = (e) => { e.preventDefault(); toggleAuth("forgot"); };
  $("link-login-forgot").onclick = (e) => { e.preventDefault(); toggleAuth("login"); };

  $("btn-logout").addEventListener("click", logout);
  $("btn-theme-toggle").addEventListener("click", toggleTheme);

  $("btn-user-menu").addEventListener("click", (e) => {
    e.stopPropagation();
    $("user-dropdown").classList.toggle("hidden");
  });
  document.addEventListener("click", () => $("user-dropdown").classList.add("hidden"));

  document.querySelectorAll(".nav-btn").forEach((btn) => btn.addEventListener("click", () => showView(btn.dataset.view)));
  document.querySelectorAll("[data-nav]").forEach((btn) => btn.addEventListener("click", () => showView(btn.dataset.nav)));
  $("btn-goto-search").addEventListener("click", () => showView("leads"));
  $("btn-brand-home").addEventListener("click", goHome);
  $("btn-brand-home").addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); goHome(); } });

  setupSuperProcura();

  $("btn-manage-niches").addEventListener("click", openNichesModal);
  $("btn-niche-rename").addEventListener("click", handleNicheRename);
  $("btn-niche-merge").addEventListener("click", handleNicheMerge);
  $("btn-niche-delete").addEventListener("click", handleNicheDelete);
  bindModalDismiss($("niches-modal"), [".close-modal-niches"]);

  $("lead-search-form").addEventListener("submit", handleSearchSubmit);
  $("btn-save-leads").addEventListener("click", handleSaveLeads);
  $("btn-export-csv").addEventListener("click", exportSearchResultsToCSV);
  $("btn-export-xlsx").addEventListener("click", exportSearchResultsToXLSX);

  const onFilterChange = () => { currentPage = 1; applyWalletFiltersAndRender(); };
  $("filter-text").addEventListener("input", debounce(() => { filters.text = $("filter-text").value; onFilterChange(); }));
  $("filter-neighborhood").addEventListener("input", debounce(() => { filters.neighborhood = $("filter-neighborhood").value; onFilterChange(); }));
  $("filter-status").addEventListener("change", () => { filters.status = $("filter-status").value; onFilterChange(); });
  $("filter-score").addEventListener("change", () => { filters.score = $("filter-score").value; onFilterChange(); });
  $("filter-niche").addEventListener("change", () => { filters.niche = $("filter-niche").value; onFilterChange(); });
  $("filter-min-rating").addEventListener("change", () => { filters.minRating = Number($("filter-min-rating").value); onFilterChange(); });
  $("page-size-select").addEventListener("change", () => { pageSize = Number($("page-size-select").value); currentPage = 1; applyWalletFiltersAndRender(); });

  document.querySelectorAll("#wallet-view-toggle .view-toggle-btn").forEach((btn) => {
    btn.addEventListener("click", () => setWalletView(btn.dataset.walletView));
  });


// ============================== DEDUPLICACAO POR TELEFONE ==============================
async function deduplicateLeadsByPhone() {
  const btn = $("btn-dedup-leads");
  setButtonLoading(btn, true);
  try {
    if (!currentUser) throw new Error("Usuario nao autenticado.");

    // Junta a mesma empresa repetida (telefone, Maps ou nome+endereço) numa linha só:
    // fica a mais antiga (nicho da 1ª vez), os campos vazios são completados e os
    // outros nichos vão para "Também em: ..." nas Observações.
    const groups = findDuplicateGroups(walletLeads.map((l) => ({ ...l })));
    if (groups.length === 0) {
      showToast("Nenhuma empresa repetida na carteira.", "success");
      return;
    }
    const total = walletLeads.length;
    const toDelete = groups.reduce((s, g) => s + g.length - 1, 0);
    const exemplos = groups.slice(0, 3).map((g) => `"${g[0].name}" (${[...new Set(g.map((l) => l.niche || "sem nicho"))].join(" + ")})`).join("; ");
    const ok = await confirmDialog(
      "Juntar empresas repetidas",
      `Encontrei ${groups.length} empresa(s) repetida(s), somando ${groups.length + toDelete} linhas. ` +
      `Cada uma vai virar uma linha só: ${toDelete} linha(s) serão juntadas e a carteira passa de ${total} para ${total - toDelete} linhas. ` +
      `Exemplos: ${exemplos}. Não tem como desfazer. Continuar?`
    );
    if (!ok) return;

    const leadsRef = db.collection("leads");
    let batch = db.batch();
    let ops = 0;
    for (const g of groups) {
      const keeper = g[0];
      const upd = {};
      for (const other of g.slice(1)) Object.assign(upd, mergeLeadInto(keeper, other));
      if (Object.keys(upd).length) { batch.update(leadsRef.doc(keeper.id), upd); ops++; }
      for (const other of g.slice(1)) { batch.delete(leadsRef.doc(other.id)); ops++; }
      if (ops >= 440) { await batch.commit(); batch = db.batch(); ops = 0; }
    }
    if (ops > 0) await batch.commit();

    showToast(`${groups.length} empresa(s) juntada(s). Sobraram ${total - toDelete} linhas na carteira.`, "success");
    writeAuditLog({
      action: "dedup_leads",
      performedByEmail: currentUserProfile?.email,
      targetUid: currentUser.uid,
      targetEmail: currentUserProfile?.email,
      amount: toDelete,
      balanceAfter: null,
      details: { companies: groups.length, removed: toDelete, before: total, after: total - toDelete },
    });
  } catch (err) {
    showToast("Erro ao juntar repetidas: " + translateFirebaseError(err), "error");
  } finally {
    setButtonLoading(btn, false);
  }
}

  $("btn-dedup-leads").addEventListener("click", deduplicateLeadsByPhone);
  $("btn-import-xlsx").addEventListener("click", () => $("import-xlsx-input").click());
  $("btn-export-wallet-xlsx").addEventListener("click", exportWalletToXLSX);
  $("import-xlsx-input").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    await handleImportXlsxFile(file);
    e.target.value = ""; // permite reimportar o mesmo arquivo depois, se preciso
  });

  $("btn-config").addEventListener("click", () => {
    $("user-dropdown").classList.add("hidden");
    openModal($("config-modal"));
    if (currentUserProfile?.isAdmin) renderAdminGoogleLimit();
    renderSearchSourceConfig();
  });
  document.querySelectorAll('input[name="search-source"]').forEach((r) => r.addEventListener("change", handleSearchSourceChange));
  $("btn-serper-key-save").addEventListener("click", handleSerperKeySave);
  $("btn-serper-key-test").addEventListener("click", handleSerperKeyTest);
  $("btn-serper-key-clear").addEventListener("click", handleSerperKeyClear);
  $("btn-serper-key-show").addEventListener("click", () => {
    const inp = $("serper-key-input");
    inp.type = inp.type === "password" ? "text" : "password";
  });
  $("btn-admin-save-google-limit").addEventListener("click", handleAdminSaveGoogleLimit);
  $("new-template-images").addEventListener("change", renderNewTemplateImagesPreview);
  $("btn-save-template").addEventListener("click", async () => {
    const btn = $("btn-save-template");
    const files = Array.from($("new-template-images").files || []);
    btn.disabled = true;
    const ok = await addTemplate($("new-template-name").value, $("new-template-content").value, files);
    btn.disabled = false;
    if (!ok) return;
    $("new-template-name").value = "";
    $("new-template-content").value = "";
    $("new-template-images").value = "";
    renderNewTemplateImagesPreview();
  });

  $("btn-admin-add-self-leads").addEventListener("click", handleAdminAddSelfCredits);
  $("btn-admin-reset-self-balance").addEventListener("click", handleAdminResetSelfBalance);
  $("btn-admin-add-credits").addEventListener("click", handleAdminAddCredits);
  $("btn-promote-to-admin").addEventListener("click", handleAdminPromote);
  $("btn-admin-update-max-leads").addEventListener("click", handleAdminUpdateMaxLeads);

  $("btn-save-details").addEventListener("click", saveLeadDetails);
  $("btn-cancel-details").addEventListener("click", () => closeModal($("lead-details-modal")));
  $("btn-delete-lead").addEventListener("click", handleDeleteLeadFromModal);

  $("confirm-ok").addEventListener("click", () => { closeModal($("confirm-modal")); if (confirmResolver) confirmResolver(true); });
  $("confirm-cancel").addEventListener("click", () => { closeModal($("confirm-modal")); if (confirmResolver) confirmResolver(false); });

  bindModalDismiss($("config-modal"), [".close-modal"]);
  bindModalDismiss($("lead-details-modal"), [".close-modal-details"]);
  bindModalDismiss($("message-modal"), [".close-modal-msg"]);

  // A janela de editar modelo fecha só pelo × ou Cancelar (clique fora não
  // perde o texto digitado); o Esc fecha só ela, não as Configurações atrás.
  document.querySelector(".close-modal-tpl").addEventListener("click", closeTemplateEdit);

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (!templateEditModal.classList.contains("hidden")) { closeTemplateEdit(); return; }
    document.querySelectorAll(".modal:not(.hidden)").forEach((m) => closeModal(m));
  });
}

// ============================== INICIALIZAÇÃO ==============================

$("footer-year").textContent = new Date().getFullYear();
setupEventListeners();

auth.onAuthStateChanged((user) => {
  if (user) {
    authSection.classList.add("hidden");
    appShell.classList.remove("hidden");
    startUserSession(user);
    showView("dashboard");
  } else {
    appShell.classList.add("hidden");
    authSection.classList.remove("hidden");
    toggleAuth("login");
    stopUserSession();
  }
});
