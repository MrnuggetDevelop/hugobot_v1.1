import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, ArrowDownToLine, ArrowUpRight, BadgeCheck, Bot, Check, ChevronDown,
  CircleHelp, Clipboard, Clock3, Cpu, ExternalLink, Gamepad2, LayoutDashboard,
  LoaderCircle, LockKeyhole, LogOut, MoreHorizontal, Pause, Play, Plus, Radio,
  RefreshCw, Search, Server, Settings2, ShieldCheck, Signal, Square, Trash2,
  Users, Wifi, X, Zap, Package, UserCog
} from 'lucide-react';
import { PluginsPage, TeamPage } from './ManagementPages.jsx';
import { NetworkPage } from './NetworkPage.jsx';

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    credentials: 'same-origin'
  });
  if (response.status === 204) return null;
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || 'Die Anfrage ist fehlgeschlagen.');
  return payload;
}

function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (days) return `${days}T ${hours}Std`;
  if (hours) return `${hours}Std ${String(minutes).padStart(2, '0')}Min`;
  return `${minutes}Min ${String(seconds).padStart(2, '0')}s`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

function formatClock(value) {
  return new Date(value).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function AuthGate({ auth, onAuthenticated }) {
  const setupRequired = auth.setupRequired;
  const setupKeyRequired = Boolean(auth.setupKeyRequired);
  const invite = new URLSearchParams(window.location.search).get('invite');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [username, setUsername] = useState(setupRequired ? 'owner' : '');
  const [displayName, setDisplayName] = useState('');
  const [setupKey, setSetupKey] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (event) => {
    event.preventDefault();
    setError('');
    if ((setupRequired || invite) && password !== confirm) return setError('Die Zugangscodes stimmen nicht überein.');
    setBusy(true);
    try {
      const path = invite ? '/api/auth/register' : setupRequired ? '/api/auth/setup' : '/api/auth/login';
      await api(path, {
        method: 'POST', body: JSON.stringify({ username, displayName: displayName || username, password, invite, setupKey })
      });
      onAuthenticated();
    } catch (reason) { setError(reason.message); }
    finally { setBusy(false); }
  };

  if (auth.devicePending) return <main className="auth-screen"><div className="auth-glow" /><div className="auth-card"><div className="brand-mark large"><LockKeyhole size={25} /></div><div className="eyebrow">GERÄTEFREIGABE</div><h1>Freigabe ausstehend</h1><p>Dieses Browsergerät wartet auf die Freigabe durch einen Owner oder Admin. Nach der Freigabe kannst du dich hier erneut anmelden.</p><div className="pending-device"><strong>{auth.devicePending.label}</strong><small>{auth.devicePending.username}</small></div><button className="button primary full" onClick={onAuthenticated}><RefreshCw size={16} />Freigabestatus prüfen</button><div className="auth-foot"><ShieldCheck size={15} />Dieses Gerät hat keinen Bot-Zugriff, bis es freigegeben wurde.</div></div></main>;

  return (
    <main className="auth-screen">
      <div className="auth-glow" />
      <div className="auth-card">
        <div className="brand-mark large"><Gamepad2 size={26} /></div>
        <div className="eyebrow">HUGOSMP · SICHERER ZUGRIFF</div>
        <h1>{invite ? 'Teambeitritt' : setupRequired ? 'Owner-Zugang einrichten' : 'Willkommen zurück'}</h1>
        <p>{invite ? 'Erstelle dein Benutzerkonto. Der Zugangscode wird nur als sicherer Passwort-Hash gespeichert.' : setupRequired
          ? setupKeyRequired ? 'Gib den einmaligen Einrichtungsschlüssel aus dem Serverstart ein und erstelle dann dein Owner-Konto.' : 'Erstelle den ersten Owner-Zugang. Dein Browsergerät wird als erstes vertrauenswürdiges Gerät freigegeben.'
          : 'Melde dich mit Benutzername und Zugangscode an. Neue Browsergeräte benötigen eine Freigabe.'}</p>
        <form onSubmit={submit} className="auth-form">
          {setupKeyRequired && <><label htmlFor="setup-key">Einmaliger Owner-Einrichtungsschlüssel</label><input id="setup-key" autoComplete="off" type="password" minLength={32} placeholder="Aus dem Fenster von Start.bat" value={setupKey} onChange={(event) => setSetupKey(event.target.value)} /></>}
          {(setupRequired || invite) && <>
            <label htmlFor="username">Benutzername</label>
            <input id="username" autoFocus={!invite} minLength={3} maxLength={32} autoComplete="username" placeholder="z. B. alex" value={username} onChange={(event) => setUsername(event.target.value)} />
            {invite && <><label htmlFor="display-name">Anzeigename</label><input id="display-name" autoFocus maxLength={64} placeholder="Dein Name" value={displayName} onChange={(event) => setDisplayName(event.target.value)} /></>}
          </>}
          {!setupRequired && !invite && <><label htmlFor="username">Benutzername</label><input id="username" autoFocus autoComplete="username" placeholder="Benutzername" value={username} onChange={(event) => setUsername(event.target.value)} /></>}
          <label htmlFor="password">Zugangscode</label>
          <input id="password" autoFocus={!setupRequired && !invite} type="password" minLength={setupRequired || invite ? 12 : 1}
            autoComplete={setupRequired ? 'new-password' : 'current-password'}
            placeholder={setupRequired || invite ? 'Mindestens 12 Zeichen' : 'Zugangscode'}
            value={password} onChange={(event) => setPassword(event.target.value)} />
          {(setupRequired || invite) && <>
            <label htmlFor="confirm">Zugangscode wiederholen</label>
            <input id="confirm" type="password" autoComplete="new-password" placeholder="Erneut eingeben"
              value={confirm} onChange={(event) => setConfirm(event.target.value)} />
          </>}
          {error && <div className="inline-error">{error}</div>}
          <button className="button primary full" disabled={busy || password.length < (setupRequired || invite ? 12 : 1) || username.length < 3 || setupKeyRequired && setupKey.length < 32}>
            {busy ? <LoaderCircle className="spin" size={17} /> : <LockKeyhole size={17} />}
            {invite ? 'Konto erstellen' : setupRequired ? 'Owner-Zugang erstellen' : 'Sicher anmelden'}
          </button>
        </form>
        <div className="auth-foot"><ShieldCheck size={15} />{auth.remoteAccess ? 'HTTPS aktiv · Gerätefreigabe erforderlich' : 'Nur lokale Verbindung · Gerät geschützt'}</div>
      </div>
    </main>
  );
}

function StatCard({ icon: Icon, label, value, detail, accent = 'mint', progress }) {
  return (
    <section className={`stat-card ${accent}`}>
      <div className="stat-top"><span className="stat-icon"><Icon size={18} /></span><span className="stat-label">{label}</span></div>
      <div className="stat-value">{value}</div>
      {progress !== undefined ? <div className="stat-progress"><span style={{ width: `${Math.min(100, Math.max(0, progress))}%` }} /></div>
        : <div className="stat-detail">{detail}</div>}
    </section>
  );
}

function StatusBadge({ account }) {
  const names = {
    online: ['Verbunden', 'online'],
    authenticating: ['Anmeldung', 'busy'],
    connecting: ['Verbindung', 'busy'],
    stopping: ['Stoppt', 'busy'],
    error: ['Fehler', 'offline'],
    offline: ['Offline', 'offline']
  };
  const [label, kind] = names[account.status] || names.offline;
  return <span className={`status-badge ${kind}`}><span className="status-dot" />{label}</span>;
}

function AccountCard({ account, onStart, onStop, onReconnect, onLogs, onDelete, onSetNetworkExit, networkExitProfiles, isOwner, busy, now, snapshotAt }) {
  const online = account.status === 'online';
  const pending = ['authenticating', 'connecting', 'stopping'].includes(account.status);
  const hasName = account.playerName;
  const liveDelta = Math.max(0, now - snapshotAt);
  return (
    <article className={`account-card ${online ? 'is-online' : ''}`}>
      <div className="card-topline">
        <div className={`avatar ${online ? 'avatar-active' : ''}`}><Bot size={23} /></div>
        <div className="account-identity">
          <div className="account-name">{hasName || account.alias}</div>
          <div className="account-subtitle">{hasName ? account.alias : 'Microsoft-Konto'}</div>
        </div>
        {account.permissions?.canDelete && <div className="account-menu-wrap"><button className="icon-button menu-button" title="Konto löschen" onClick={() => onDelete(account)}><MoreHorizontal size={19} /></button></div>}
      </div>
      <div className="account-state-row"><StatusBadge account={account} />
        <span className={`afk-state ${account.afk ? 'afk-on' : ''}`}><span className="afk-dot" />{account.afk ? 'AFK-Zeit läuft' : online ? 'AFK ausstehend' : 'AFK nicht aktiv'}</span>
      </div>
      {account.error && <div className="account-error"><CircleHelp size={14} />{account.error}</div>}
      {isOwner && <label className="network-assignment">Network exit<select value={account.networkExitProfileId || ''} disabled={busy || online || pending} onChange={(event) => onSetNetworkExit(account, event.target.value || null)}>
        <option value="">Default network route</option>
        {networkExitProfiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}{profile.status !== 'connected' || !profile.interfaceAlias ? ' · offline; bot start blocked until ready' : ' · ready'}</option>)}
      </select></label>}
      <div className="account-metrics">
        <div className="mini-metric"><span>VERBINDUNG</span><strong>{online ? formatDuration(account.connectionDurationMs + liveDelta) : '—'}</strong></div>
        <div className="mini-metric"><span>GESAMTE AFK-ZEIT</span><strong>{formatDuration(account.afkDurationMs + (account.afk ? liveDelta : 0))}</strong></div>
        <div className="mini-metric"><span>BOT RAM · CPU</span><strong>{account.rssBytes ? `${formatBytes(account.rssBytes)} · ${account.cpuPercent.toFixed(1)}%` : '—'}</strong></div>
      </div>
      <div className="account-actions">
        {account.permissions?.canStart && (online || pending) && account.permissions?.canStop ? <button className="button stop-button" onClick={() => onStop(account)} disabled={busy || account.status === 'stopping'}>
          {account.status === 'stopping' ? <LoaderCircle className="spin" size={16} /> : <Square size={14} fill="currentColor" />}Stop
        </button> : account.permissions?.canStart && !online && !pending ? <button className="button primary" onClick={() => onStart(account)} disabled={busy}>
          {pending ? <LoaderCircle className="spin" size={16} /> : <Play size={15} fill="currentColor" />}Start
        </button> : account.permissions?.canStop && (online || pending) ? <button className="button stop-button" onClick={() => onStop(account)} disabled={busy || account.status === 'stopping'}><Square size={14} fill="currentColor" />Stop</button> : null}
        {account.permissions?.canStart && account.permissions?.canStop && <button className="button secondary" onClick={() => onReconnect(account)} disabled={busy} title="Erneut verbinden">
          <RefreshCw size={15} />Reconnect
        </button>}
        {account.permissions?.canLogs && <button className="button logs-button" onClick={() => onLogs(account)} title="Individuelle Logs öffnen"><Activity size={17} /></button>}
      </div>
    </article>
  );
}

function Modal({ title, subtitle, onClose, children, size = '' }) {
  useEffect(() => {
    const closeOnEscape = (event) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className={`modal ${size}`} role="dialog" aria-modal="true">
        <div className="modal-heading"><div><div className="modal-title">{title}</div>{subtitle && <div className="modal-subtitle">{subtitle}</div>}</div>
          <button className="icon-button" onClick={onClose} aria-label="Schließen"><X size={19} /></button></div>
        {children}
      </section>
    </div>
  );
}

export default function App() {
  const [auth, setAuth] = useState(null);
  const [data, setData] = useState(null);
  const [networkExitProfiles, setNetworkExitProfiles] = useState([]);
  const [view, setView] = useState('dashboard');
  const [busyId, setBusyId] = useState(null);
  const [notice, setNotice] = useState('');
  const [modal, setModal] = useState(null);
  const [logs, setLogs] = useState([]);
  const [logsFor, setLogsFor] = useState(null);
  const [settingsHost, setSettingsHost] = useState('');
  const [settingsPort, setSettingsPort] = useState('25565');
  const [githubRepository, setGithubRepository] = useState('');
  const [filter, setFilter] = useState('');
  const [now, setNow] = useState(Date.now());
  const [authCode, setAuthCode] = useState(null);
  const [authStarting, setAuthStarting] = useState(false);
  const [dismissedAuthId, setDismissedAuthId] = useState(null);
  const wsRef = useRef(null);
  const noticeTimer = useRef(null);
  const snapshotAt = useRef(Date.now());

  const refresh = useCallback(async () => {
    try {
      const state = await api('/api/state');
      snapshotAt.current = Date.now();
      setData(state);
      setSettingsHost(state.settings.serverHost);
      setSettingsPort(String(state.settings.serverPort));
      setGithubRepository(state.settings.githubRepository || '');
      if (auth?.user?.role === 'owner') {
        try { setNetworkExitProfiles(((await api('/api/network?interfaces=false')).profiles || []).filter((profile) => profile.protocol === 'wireguard')); } catch { setNetworkExitProfiles([]); }
      }
    } catch (error) {
      if (error.message.includes('erneut anmelden')) setAuth({ setupRequired: false, authenticated: false });
    }
  }, [auth?.user?.role]);

  const checkAuth = useCallback(async () => {
    try { setAuth(await api('/api/auth/status')); }
    catch { setAuth({ setupRequired: false, authenticated: false }); }
  }, []);

  useEffect(() => { checkAuth(); }, [checkAuth]);
  useEffect(() => {
    if (!auth?.authenticated) return undefined;
    refresh();
    const poll = setInterval(refresh, 5000);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${scheme}://${window.location.host}/ws`);
    wsRef.current = ws;
    ws.onmessage = (event) => {
      try {
        const message = JSON.parse(event.data);
        if (message.type === 'refresh') refresh();
        if (message.type === 'auth-code') {
          setDismissedAuthId(null);
          setAuthCode(message);
          setAuthStarting(false);
          refresh();
        }
        if (message.type === 'log' && logsFor?.id === message.accountId) {
          setLogs((current) => [...current, message.log].slice(-500));
        }
      } catch { /* malformed event ignored */ }
    };
    ws.onclose = () => { if (wsRef.current === ws) wsRef.current = null; };
    return () => { clearInterval(poll); clearInterval(tick); ws.close(); };
  }, [auth?.authenticated, refresh, logsFor?.id]);

  useEffect(() => () => clearTimeout(noticeTimer.current), []);

  const announce = (message) => {
    setNotice(message);
    clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(''), 3400);
  };

  const run = async (task, success) => {
    try { await task(); if (success) announce(success); await refresh(); }
    catch (error) { announce(error.message); }
  };

  const start = (account) => run(async () => {
    setBusyId(account.id);
    try { await api(`/api/accounts/${account.id}/start`, { method: 'POST' }); }
    finally { setBusyId(null); }
  });
  const stop = (account) => run(async () => {
    setBusyId(account.id);
    try { await api(`/api/accounts/${account.id}/stop`, { method: 'POST' }); }
    finally { setBusyId(null); }
  });
  const reconnect = (account) => run(async () => {
    setBusyId(account.id);
    try { await api(`/api/accounts/${account.id}/reconnect`, { method: 'POST' }); }
    finally { setBusyId(null); }
  }, 'Neuer Verbindungsversuch gestartet.');

  const setNetworkExit = (account, networkExitProfileId) => run(async () => {
    await api(`/api/accounts/${account.id}/network-exit`, { method: 'PATCH', body: JSON.stringify({ networkExitProfileId }) });
  }, 'Network-Exit-Zuweisung gespeichert.');

  const addMicrosoftAccount = async () => {
    window.open('https://www.microsoft.com/link', '_blank', 'noopener,noreferrer');
    setAuthStarting(true);
    setModal(null);
    await run(async () => {
      await api('/api/accounts', { method: 'POST', body: JSON.stringify({}) });
    }, 'Microsoft-Anmeldung gestartet. Folge dem Gerätecode im Dashboard.');
  };

  const showLogs = async (account) => {
    setLogsFor(account);
    setModal('logs');
    try { setLogs((await api(`/api/accounts/${account.id}/logs?limit=300`)).logs); }
    catch (error) { announce(error.message); }
  };

  const deleteAccount = (account) => {
    setModal({ type: 'delete', account });
  };

  const confirmDelete = async () => {
    const account = modal.account;
    await run(async () => {
      await api(`/api/accounts/${account.id}`, { method: 'DELETE' });
      setModal(null);
    }, 'Konto und verschlüsselter Token-Cache entfernt.');
  };

  const saveSettings = async (event) => {
    event.preventDefault();
    await run(async () => {
      const result = await api('/api/settings', {
        method: 'PATCH',
        body: JSON.stringify({ serverHost: settingsHost, serverPort: Number(settingsPort), githubRepository })
      });
      setData((current) => current ? { ...current, settings: result.settings } : current);
    }, 'Servereinstellungen gespeichert.');
  };

  const openLogs = async (event, account) => {
    event.preventDefault();
    await showLogs(account);
  };

  const copyCode = async () => {
    if (!authCode?.userCode) return;
    await navigator.clipboard.writeText(authCode.userCode);
    announce('Anmeldecode kopiert.');
  };

  const handleLogout = () => run(async () => {
    await api('/api/auth/logout', { method: 'POST' });
    setData(null);
    setAuth({ setupRequired: false, authenticated: false });
    setAuthCode(null);
  });

  const accounts = data?.accounts || [];
  const metrics = data?.metrics;
  const shownAccounts = useMemo(() => accounts.filter((account) => {
    const haystack = `${account.playerName || ''} ${account.alias}`.toLowerCase();
    return haystack.includes(filter.trim().toLowerCase());
  }), [accounts, filter]);
  const afkTotal = (metrics?.afkTotalMs || 0) + accounts.filter((account) => account.afk).length * Math.max(0, now - snapshotAt.current);
  const activeCount = metrics?.activeBots || 0;
  const offlineCount = metrics?.offlineBots || 0;
  const pendingAccount = accounts.find((account) => account.pendingAuth && account.id !== dismissedAuthId);
  const latestAuth = authCode || (pendingAccount ? { ...pendingAccount.pendingAuth, accountId: pendingAccount.id } : null);

  if (!auth) return <div className="loading-screen"><span className="brand-mark"><Gamepad2 /></span><LoaderCircle className="spin" size={20} /></div>;
  if (!auth.authenticated) return <AuthGate auth={auth} onAuthenticated={checkAuth} />;
  const canManage = ['owner', 'admin'].includes(auth.user?.role);
  const isOwner = auth.user?.role === 'owner';
  const canStartAny = accounts.some((account) => account.permissions?.canStart);
  const canStopAny = accounts.some((account) => account.permissions?.canStop);
  const pageTitles = { dashboard: 'Dashboard', accounts: 'Accounts', settings: 'Einstellungen', team: 'Team und Geräte', plugins: 'Plugins', network: 'Network Manager' };

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="sidebar-brand"><span className="brand-mark"><Gamepad2 size={20} /></span><div><strong>HUGO<span>SMP</span></strong><small>AFK MANAGER</small></div></div>
        <div className="sidebar-label">WORKSPACE</div>
        <button className={`nav-item ${view === 'dashboard' ? 'selected' : ''}`} onClick={() => setView('dashboard')}>
          <LayoutDashboard size={17} />Dashboard<span className="nav-accent" />
        </button>
        <button className={`nav-item ${view === 'accounts' ? 'selected' : ''}`} onClick={() => setView('accounts')}>
          <Users size={17} />Accounts<span className="nav-count">{accounts.length}</span>
        </button>
        {canManage && <><div className="sidebar-label lower">MANAGEMENT</div>
          <button className={`nav-item ${view === 'team' ? 'selected' : ''}`} onClick={() => setView('team')}><UserCog size={17} />Team und Geräte</button>
          {isOwner && <button className={`nav-item ${view === 'plugins' ? 'selected' : ''}`} onClick={() => setView('plugins')}><Package size={17} />Plugins</button>}
          {isOwner && <button className={`nav-item ${view === 'network' ? 'selected' : ''}`} onClick={() => setView('network')}><Wifi size={17} />Network Manager</button>}
          <button className={`nav-item ${view === 'settings' ? 'selected' : ''}`} onClick={() => setView('settings')}><Settings2 size={17} />Einstellungen</button>
        </>}
        <div className="sidebar-bottom">
          <div className="sidebar-server"><span className="live-dot" /><div><strong>Serververbindung</strong><small>{data?.settings.serverHost || 'hugosmp.net'}:{data?.settings.serverPort || 25565}</small></div><Signal size={15} /></div>
          <button className="nav-item logout-item" onClick={handleLogout}><LogOut size={17} />Abmelden</button>
          <div className="sidebar-version">{auth.user?.role?.toUpperCase()} <span>{auth.user?.username}</span></div>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <div className="breadcrumb"><span>HugoSMP</span><span className="crumb-slash">/</span><strong>{pageTitles[view] || 'Dashboard'}</strong></div>
          <div className="topbar-actions"><div className="system-live"><span className="live-dot" />System aktiv</div><div className="topbar-divider" />
            <button className="user-chip" title={`Rolle: ${auth.user?.role}`}><span className="user-avatar"><LockKeyhole size={15} /></span><span>{auth.user?.displayName || auth.user?.username}</span><ChevronDown size={14} /></button>
          </div>
        </header>

        <div className="content-wrap">
          {['dashboard', 'accounts'].includes(view) ? <>
            <section className="page-heading">
              <div><div className="eyebrow"><span className="eyebrow-line" />CONTROL CENTER</div><h1>{view === 'accounts' ? 'Deine Accounts' : 'Bot-Übersicht'}</h1>
                <p>Verwalte deine HugoSMP-Verbindungen an einem Ort.</p></div>
              <div className="heading-actions">
                {canStopAny && <button className="button secondary" onClick={() => run(() => api('/api/accounts/stop-all', { method: 'POST' }), 'Freigegebene Bots gestoppt.')} disabled={!accounts.length}>
                  <Pause size={15} />Alle stoppen</button>}
                {canStartAny && <button className="button primary" onClick={() => run(() => api('/api/accounts/start-all', { method: 'POST' }), 'Freigegebene Bots werden gestartet.')} disabled={!accounts.length}>
                  <Play size={15} fill="currentColor" />Alle starten</button>}
                {canManage && <button className="button add-button" onClick={() => setModal('add')}><Plus size={17} />Account hinzufügen</button>}
              </div>
            </section>

            <section className="stats-grid">
              <StatCard icon={Users} label="GESAMTE ACCOUNTS" value={String(accounts.length).padStart(2, '0')} detail="Microsoft-Konten" accent="mint" />
              <StatCard icon={Radio} label="AKTIVE BOTS" value={String(activeCount).padStart(2, '0')} detail={activeCount ? 'Verbindungen laufen' : 'Keine Verbindung aktiv'} accent="blue" />
              <StatCard icon={Bot} label="OFFLINE" value={String(offlineCount).padStart(2, '0')} detail="bereit zum Start" accent="slate" />
              <StatCard icon={Clock3} label="GESAMTE AFK-ZEIT" value={formatDuration(afkTotal)} detail="über alle Accounts" accent="violet" />
              <StatCard icon={Cpu} label="CPU-AUSLASTUNG" value={`${(metrics?.cpuPercent || 0).toFixed(1)}%`} progress={metrics?.cpuPercent || 0} accent="orange" />
              <StatCard icon={Activity} label="RAM-AUSLASTUNG" value={`${(metrics?.ramPercent || 0).toFixed(0)}%`} detail={`${formatBytes(metrics?.ramUsedBytes)} / ${formatBytes(metrics?.ramTotalBytes)}`} accent="cyan" />
            </section>

            <section className="server-strip">
              <div className="server-strip-icon"><Server size={18} /></div>
              <div className="server-info"><span>VERBUNDENER SERVER</span><strong>{data?.settings.serverHost || 'hugosmp.net'}<i>:{data?.settings.serverPort || 25565}</i></strong></div>
              <div className="server-version"><span>MINECRAFT VERSION</span><strong>{data?.settings.minecraftVersion || '1.21.11'}</strong></div>
              <div className="server-health"><span className="live-dot" /><span>{data?.deployment?.remoteAccess ? 'HTTPS · Gerätefreigabe' : 'Lokal geschützt'}</span></div>
              {canManage && <button className="server-edit" onClick={() => setView('settings')}><Settings2 size={15} />Server ändern</button>}
            </section>

            <section className="accounts-section">
              <div className="section-heading"><div><div className="section-kicker">BOT INSTANCES <span>{accounts.length.toString().padStart(2, '0')}</span></div><h2>{view === 'accounts' ? 'Alle Accounts' : 'Deine Bot-Accounts'}</h2></div>
                <div className="section-tools"><div className="search-box"><Search size={15} /><input placeholder="Account suchen" value={filter} onChange={(event) => setFilter(event.target.value)} /><kbd>⌘ K</kbd></div><button className="icon-button tool-refresh" onClick={refresh} title="Aktualisieren"><RefreshCw size={16} /></button></div>
              </div>
              {shownAccounts.length ? <div className="account-grid">
                {shownAccounts.map((account) => <AccountCard key={account.id} account={account} busy={busyId === account.id} now={now} snapshotAt={snapshotAt.current}
                  onStart={start} onStop={stop} onReconnect={reconnect} onLogs={showLogs} onDelete={deleteAccount} onSetNetworkExit={setNetworkExit} networkExitProfiles={networkExitProfiles} isOwner={isOwner} />)}
                {canManage && <button className="add-account-card" onClick={() => setModal('add')}><span><Plus size={21} /></span><strong>Account hinzufügen</strong><small>Mit Microsoft sicher anmelden</small></button>}
              </div> : <div className="empty-state"><span className="empty-icon"><Bot size={24} /></span><h3>{accounts.length ? 'Keine Accounts gefunden' : 'Noch keine Accounts freigegeben'}</h3><p>{accounts.length ? 'Passe deine Suche an.' : canManage ? 'Füge ein Microsoft-Konto hinzu, um deinen ersten Bot zu starten.' : 'Bitte einen Admin, dir einen Account freizugeben.'}</p>{!accounts.length && canManage && <button className="button primary" onClick={() => setModal('add')}><Plus size={16} />Ersten Account hinzufügen</button>}</div>}
            </section>

            <footer className="page-footer"><span><ShieldCheck size={14} />Verbindungen bleiben aktiv, wenn du den Browser schließt.</span><span>Headless · Kein Minecraft-Rendering</span></footer>
          </> : view === 'settings' && canManage ? <SettingsPage host={settingsHost} setHost={setSettingsHost} port={settingsPort} setPort={setSettingsPort} githubRepository={githubRepository} setGithubRepository={setGithubRepository} save={saveSettings} onLogout={handleLogout} />
            : view === 'team' && canManage ? <TeamPage accounts={accounts} currentUser={auth.user} />
              : view === 'plugins' && isOwner ? <PluginsPage />
                : view === 'network' && isOwner ? <NetworkPage />
                : <div className="loading-screen"><LoaderCircle className="spin" size={20} /></div>}
        </div>
      </main>

      {modal === 'add' && canManage && <Modal title="Microsoft-Konto hinzufügen" subtitle="Melde dich direkt bei Microsoft an. Das echte Java-Profil wird automatisch übernommen." onClose={() => setModal(null)}>
        <div className="modal-form">
          <div className="secure-note"><ShieldCheck size={16} /><span>Kein Passwort eingeben. Microsoft-, Xbox- und Minecraft-Tokens werden verschlüsselt lokal gespeichert; sie erscheinen nicht im Dashboard.</span></div>
          <div className="modal-actions"><button type="button" className="button secondary" onClick={() => setModal(null)}>Abbrechen</button><button type="button" className="button primary" onClick={addMicrosoftAccount}><ExternalLink size={16} />Add Microsoft Account</button></div>
        </div>
      </Modal>}

      {modal === 'logs' && logsFor && <Modal title="Bot-Logs" subtitle={`${logsFor.playerName || logsFor.alias} · die letzten Meldungen`} onClose={() => { setModal(null); setLogsFor(null); }} size="wide">
        <div className="logs-toolbar"><span><span className="live-dot" />Live-Log</span><button className="button small secondary" onClick={() => showLogs(logsFor)}><RefreshCw size={14} />Aktualisieren</button></div>
        <div className="log-list">{logs.length ? logs.map((log) => <div key={log.id} className={`log-row ${log.level}`}><time>{formatClock(log.createdAt)}</time><span className="log-level">{log.level === 'success' ? 'OK' : log.level === 'error' ? 'ERR' : log.level === 'warn' ? 'WARN' : log.level === 'chat' ? 'CHAT' : 'INFO'}</span><span className="log-message">{log.message}</span></div>) : <div className="log-empty">Noch keine Logeinträge.</div>}</div>
      </Modal>}

      {modal?.type === 'delete' && <Modal title="Account entfernen?" subtitle="Diese Aktion kann nicht rückgängig gemacht werden." onClose={() => setModal(null)}>
        <div className="delete-copy">Der lokale Account <strong>{modal.account.playerName || modal.account.alias}</strong>, seine Logs und der verschlüsselte Microsoft-Token-Cache werden gelöscht.</div>
        <div className="modal-actions"><button className="button secondary" onClick={() => setModal(null)}>Abbrechen</button><button className="button danger" onClick={confirmDelete}><Trash2 size={15} />Account entfernen</button></div>
      </Modal>}

      {latestAuth && <Modal title="Microsoft-Anmeldung" subtitle="Melde dieses Konto mit dem Gerätecode an." onClose={() => { setDismissedAuthId(latestAuth.accountId); setAuthCode(null); }}>
        <div className="device-code-panel"><div className="device-code-label">DEIN ANMELDECODE</div><div className="device-code-value">{latestAuth.userCode}</div>
          <button className="button secondary full" onClick={copyCode}><Clipboard size={16} />Code kopieren</button>
          <a className="button primary full link-button" href={latestAuth.verificationUri || 'https://www.microsoft.com/link'} target="_blank" rel="noopener noreferrer"><ExternalLink size={16} />Microsoft-Anmeldeseite öffnen</a>
          <p>Gib den Code auf der Microsoft-Seite ein und bestätige den Zugriff. Dieses Fenster kann geöffnet bleiben.</p>
        </div>
      </Modal>}

      {authStarting && !latestAuth && <Modal title="Microsoft-Anmeldung wird vorbereitet" subtitle="Die offizielle Anmeldeseite wurde geöffnet." onClose={() => setAuthStarting(false)}>
        <div className="device-code-panel"><LoaderCircle className="spin" size={24} /><p>Warte auf Microsofts Gerätecode. Sobald er bereit ist, erscheint er hier.</p></div>
      </Modal>}

      {notice && <div className="toast"><span><Check size={15} /></span>{notice}<button onClick={() => setNotice('')}><X size={14} /></button></div>}
    </div>
  );
}

function SettingsPage({ host, setHost, port, setPort, githubRepository, setGithubRepository, save, onLogout }) {
  const [advanced, setAdvanced] = useState(false);
  const [updateInfo, setUpdateInfo] = useState(null);
  const [updateError, setUpdateError] = useState('');
  const checkUpdates = async () => {
    setUpdateError('');
    try { setUpdateInfo(await api('/api/updates')); } catch (error) { setUpdateError(error.message); }
  };
  useEffect(() => { checkUpdates(); }, []);
  return <>
    <section className="page-heading settings-heading"><div><div className="eyebrow"><span className="eyebrow-line" />CONFIGURATION</div><h1>Einstellungen</h1><p>Lokale Verbindung und Datenschutz konfigurieren.</p></div><button className="button secondary" onClick={onLogout}><LogOut size={15} />Abmelden</button></section>
    <div className="settings-layout">
      <form className="settings-panel" onSubmit={save}>
        <div className="settings-panel-head"><span className="settings-icon"><Server size={18} /></span><div><h2>Minecraft-Server</h2><p>Adresse für neue Bot-Verbindungen</p></div></div>
        <div className="settings-fields"><div><label htmlFor="server-host">Minecraft-Serveradresse</label><input id="server-host" required maxLength={253} value={host} onChange={(event) => setHost(event.target.value)} placeholder="hugosmp.net" /></div>
          <div className="port-field"><label htmlFor="server-port">Port</label><input id="server-port" required type="number" min="1" max="65535" value={port} onChange={(event) => setPort(event.target.value)} /></div>
          <div className="full-field"><label htmlFor="github-repository">GitHub-Repository für App-Releases</label><input id="github-repository" maxLength={180} value={githubRepository} onChange={(event) => setGithubRepository(event.target.value)} placeholder="owner/repository" /></div></div>
        <div className="settings-readonly"><span>Minecraft-Version</span><strong>1.21.11</strong><span>Microsoft Auth</span><strong>Gerätecode</strong></div>
        <div className="settings-footer"><span>Änderungen werden bei neu gestarteten Bots verwendet.</span><button className="button primary"><Check size={15} />Änderungen speichern</button></div>
      </form>
      <aside className="privacy-panel"><div className="privacy-icon"><ShieldCheck size={20} /></div><h3>Geräte und Tokens sind geschützt</h3><p>Remote-Zugriff erfordert HTTPS und freigegebene Geräte. Tokens werden unter Windows per DPAPI und unter Linux per AES-256-GCM geschützt; Benutzerpasswörter liegen nur als scrypt-Hash vor.</p><div className="privacy-row"><span><Check size={14} /> Keine Zugangsdaten in Logs</span><span><Check size={14} /> Audit-Protokoll aktiv</span><span><Check size={14} /> Headless, ohne Rendering</span></div></aside>
      <section className="settings-panel resource-panel"><div className="settings-panel-head"><span className="settings-icon"><Zap size={18} /></span><div><h2>Ressourcen & Prozesse</h2><p>Lokale Prozessverwaltung</p></div></div><div className="resource-description">Jeder Account läuft in einem eigenen Node.js-Prozess. Wenn du das Browserfenster schließt, bleiben Backend und Bots aktiv. Beim nächsten App-Start werden Accounts mit aktivierter Verbindung wiederhergestellt.</div><button type="button" className="text-action" onClick={() => setAdvanced((value) => !value)}>{advanced ? 'Details ausblenden' : 'Details anzeigen'}<ArrowUpRight size={14} /></button>{advanced && <div className="advanced-details"><div><span>Bot-Rendering</span><strong>Deaktiviert</strong></div><div><span>Chunk-Sichtweite</span><strong>Minimal</strong></div><div><span>Auto-Reconnect</span><strong>Mit wachsender Verzögerung</strong></div><div><span>Lokaler Speicher</span><strong>%LOCALAPPDATA%\HugoSMP-AFK-Manager</strong></div></div>}</section>
      <section className="settings-panel resource-panel"><div className="settings-panel-head"><span className="settings-icon"><ArrowDownToLine size={18} /></span><div><h2>App-Updates</h2><p>GitHub Releases für Installationspakete</p></div></div><div className="resource-description">{updateInfo?.configured ? updateInfo.updateAvailable ? `Neue Version verfügbar: ${updateInfo.version}` : 'Die installierte Version ist aktuell.' : 'Trage oben ein GitHub-Repository ein, um Releases zu prüfen.'}</div>{updateError && <div className="inline-error">{updateError}</div>}<div className="inline-actions"><button type="button" className="button secondary" onClick={checkUpdates}><RefreshCw size={14} />Auf Updates prüfen</button>{updateInfo?.updateAvailable && <a className="button primary link-button" href={updateInfo.downloadUrl || updateInfo.releaseUrl} target="_blank" rel="noreferrer"><ArrowDownToLine size={14} />{updateInfo.downloadUrl ? 'Installer herunterladen' : 'Release öffnen'}</a>}</div></section>
    </div>
  </>;
}
