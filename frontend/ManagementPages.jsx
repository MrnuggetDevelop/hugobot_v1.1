import { useEffect, useState } from 'react';
import { Activity, Check, ChevronDown, Download, ExternalLink, LoaderCircle, LockKeyhole, Package, Pause, Play, Plus, RefreshCw, Shield, ShieldCheck, Trash2, Users, X } from 'lucide-react';

async function api(url, options = {}) {
  const response = await fetch(url, { ...options, credentials: 'same-origin', headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
  if (response.status === 204) return null;
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || 'Die Anfrage ist fehlgeschlagen.');
  return payload;
}

function Panel({ title, subtitle, icon: Icon = Shield, children, className = '' }) {
  return <section className={`settings-panel management-panel ${className}`}><div className="settings-panel-head"><span className="settings-icon"><Icon size={18} /></span><div><h2>{title}</h2><p>{subtitle}</p></div></div>{children}</section>;
}

function usePageNotice() {
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const run = async (task, success = '') => {
    setBusy(true);
    try { await task(); if (success) setNotice(success); }
    catch (error) { setNotice(error.message); }
    finally { setBusy(false); }
  };
  return { notice, setNotice, busy, run };
}

export function PluginsPage() {
  const { notice, setNotice, busy, run } = usePageNotice();
  const [plugins, setPlugins] = useState([]);
  const [repositories, setRepositories] = useState([]);
  const [query, setQuery] = useState('');
  const [repo, setRepo] = useState('');
  const [review, setReview] = useState(null);
  const [approved, setApproved] = useState([]);
  const [autoUpdate, setAutoUpdate] = useState(false);
  const [logs, setLogs] = useState(null);

  const load = async () => setPlugins((await api('/api/plugins')).plugins);
  useEffect(() => { load().catch((error) => setNotice(error.message)); }, []);

  const search = (event) => {
    event?.preventDefault();
    run(async () => setRepositories((await api(`/api/plugins/marketplace?q=${encodeURIComponent(query)}`)).repositories), 'Marketplace aktualisiert.');
  };

  const inspect = async (source) => {
    setRepo(source);
    setReview(null);
    setApproved([]);
    await run(async () => {
      const { plugin } = await api('/api/plugins/inspect', { method: 'POST', body: JSON.stringify({ repo: source }) });
      setReview(plugin);
      if (plugin.publisherChanged) setNotice('Publisher-Schlüssel hat sich geändert. Installation und Updates sind blockiert.');
    });
  };

  const install = async (event) => {
    event.preventDefault();
    if (!review || review.publisherChanged || review.capabilities.some((capability) => !approved.includes(capability))) return;
    await run(async () => {
      await api('/api/plugins/install', { method: 'POST', body: JSON.stringify({ repo, approvedCapabilities: approved, autoUpdate }) });
      await load();
      setReview(null);
      setNotice('Signaturgeprüft installiert. Das Plugin bleibt zunächst deaktiviert.');
    });
  };

  const toggle = async (plugin) => run(async () => {
    await api(`/api/plugins/${plugin.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: !plugin.enabled }) });
    await load();
  }, plugin.enabled ? 'Plugin deaktiviert.' : 'Plugin aktiviert.');

  const update = async (plugin) => {
    await inspect(plugin.repo);
  };

  const remove = (plugin) => run(async () => {
    if (!window.confirm(`Plugin „${plugin.name}“ wirklich deinstallieren?`)) return;
    await api(`/api/plugins/${plugin.id}`, { method: 'DELETE' });
    await load();
  }, 'Plugin deinstalliert.');

  const openLogs = async (plugin) => run(async () => setLogs({ plugin, entries: (await api(`/api/plugins/${plugin.id}/logs`)).logs }));

  const checkUpdates = () => run(async () => { setPlugins((await api('/api/plugins/check-updates', { method: 'POST', body: '{}' })).plugins); }, 'Updateprüfung abgeschlossen.');

  return <>
    <section className="page-heading"><div><div className="eyebrow"><span className="eyebrow-line" />EXTENSIONS</div><h1>Plugin Manager</h1><p>Signierte Erweiterungen aus GitHub verwalten. Plugins sind nach der Installation zunächst deaktiviert.</p></div><button className="button secondary" onClick={checkUpdates} disabled={busy}><RefreshCw size={15} />Updates prüfen</button></section>
    {notice && <div className="inline-notice" role="status">{notice}<button className="icon-button" onClick={() => setNotice('')}><X size={15} /></button></div>}
    <div className="management-grid">
      <Panel title="Installierte Plugins" subtitle="Versionen, Berechtigungen und Fehlerstatus" icon={Package}>
        {plugins.length ? <div className="plugin-list">{plugins.map((plugin) => <article className="plugin-row" key={plugin.id}>
          <div className="plugin-row-main"><div className="plugin-category">{plugin.category}</div><h3>{plugin.name} <span>v{plugin.version}</span></h3><p>{plugin.description || plugin.repo}</p><small>Publisher {plugin.fingerprint}</small>
            {plugin.error && <div className="inline-error">{plugin.error}</div>}{plugin.updateAvailable && <div className="plugin-update">Update verfügbar: v{plugin.updateAvailable}</div>}
            <div className="plugin-capabilities">{plugin.capabilities.map((cap) => <span key={cap}>{cap}</span>)}</div>
          </div>
          <div className="plugin-row-actions"><button className={`button ${plugin.enabled ? 'secondary' : 'primary'}`} onClick={() => toggle(plugin)} disabled={busy}>{plugin.enabled ? <Pause size={14} /> : <Play size={14} />}{plugin.enabled ? 'Deaktivieren' : 'Aktivieren'}</button>
            {plugin.updateAvailable && <button className="button secondary" onClick={() => update(plugin)} disabled={busy}><Download size={14} />Update</button>}
            <button className="button secondary" onClick={() => openLogs(plugin)} disabled={busy}><Activity size={14} />Logs</button>
            <button className="button danger" onClick={() => remove(plugin)} disabled={busy} aria-label="Plugin deinstallieren"><Trash2 size={14} /></button></div>
        </article>)}</div> : <div className="empty-inline"><Package size={22} /><strong>Keine Plugins installiert</strong><span>Plugins aus dem Marketplace werden hier angezeigt.</span></div>}
      </Panel>
      <Panel title="GitHub Marketplace" subtitle="Öffentliche Repositories mit hugosmp-plugin Topic" icon={Download}>
        <form className="management-form" onSubmit={search}><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Plugin suchen" maxLength={60} /><button className="button primary" disabled={busy}><RefreshCw size={14} />Suchen</button></form>
        <div className="market-list">{repositories.map((item) => <article className="market-card" key={item.repo}><div><strong>{item.repo}</strong><p>{item.description || 'Keine Beschreibung'}</p><small>{item.stars} Sterne · Aktualisiert {new Date(item.updatedAt).toLocaleDateString('de-DE')}</small></div><button className="button secondary" onClick={() => inspect(item.repo)} disabled={busy}>Prüfen</button></article>)}
          {!repositories.length && <div className="empty-inline compact">Marketplace-Suche starten oder GitHub-Repository direkt eingeben.</div>}</div>
        <form className="management-form direct-repo" onSubmit={(event) => { event.preventDefault(); inspect(repo); }}><input value={repo} onChange={(event) => setRepo(event.target.value)} placeholder="owner/repository" maxLength={200} /><button className="button secondary" disabled={!repo || busy}>Release prüfen</button></form>
      </Panel>
    </div>
    <Panel title="Plugin API und Sicherheit" subtitle="Öffentliche Schnittstelle für Community-Entwickler" icon={ShieldCheck} className="management-wide">
      <p className="management-copy">API v1 startet jedes Plugin in einem eigenen Node.js-Prozess. Berechtigungen werden im Manifest angefordert und beim Installieren einzeln bestätigt. Releases benötigen ein Ed25519-Signaturpaket; automatische Updates stoppen bei Schlüssel- oder Berechtigungsänderungen.</p>
      <a className="text-action" href="/docs/plugin-api.md" target="_blank" rel="noreferrer">Plugin API Dokumentation öffnen <ExternalLink size={14} /></a>
    </Panel>

    {review && <div className="modal-backdrop"><section className="modal wide" role="dialog" aria-modal="true"><div className="modal-heading"><div><div className="modal-title">Plugin prüfen</div><div className="modal-subtitle">{review.name} · v{review.version} · {review.category}</div></div><button className="icon-button" onClick={() => setReview(null)}><X size={19} /></button></div>
      <div className="secure-note"><ShieldCheck size={17} /><span>Release-Signatur gültig. Publisher-Fingerprint: <code>{review.fingerprint}</code></span></div>
      {review.publisherChanged && <div className="inline-error">Der Publisher-Schlüssel unterscheidet sich von der installierten Version. Das Plugin kann nicht aktualisiert werden.</div>}
      {review.capabilities.length ? <div className="permission-review"><strong>Vom Plugin angeforderte Berechtigungen</strong>{review.capabilities.map((capability) => <label key={capability}><input type="checkbox" checked={approved.includes(capability)} onChange={(event) => setApproved((current) => event.target.checked ? [...current, capability] : current.filter((value) => value !== capability))} /><span><b>{capability}</b><small>{capability === 'bots.control' ? 'Bots starten und stoppen' : capability === 'accounts.read' ? 'Accountname und Status lesen' : capability === 'logs.read' ? 'Bot-Logs lesen' : capability === 'settings.read' ? 'Servereinstellungen lesen' : 'Dashboard-Benachrichtigungen senden'}</small></span></label>)}</div> : <p>Dieses Plugin fordert keine zusätzlichen API-Berechtigungen an.</p>}
      <label className="check-line"><input type="checkbox" checked={autoUpdate} onChange={(event) => setAutoUpdate(event.target.checked)} />Automatische Updates aktivieren, solange Publisher-Schlüssel und Berechtigungen gleich bleiben</label>
      <div className="modal-actions"><button className="button secondary" onClick={() => setReview(null)}>Abbrechen</button><button className="button primary" onClick={install} disabled={busy || review.publisherChanged || review.capabilities.some((capability) => !approved.includes(capability))}><Download size={15} />Signiert installieren</button></div>
    </section></div>}

    {logs && <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && setLogs(null)}><section className="modal wide" role="dialog" aria-modal="true"><div className="modal-heading"><div><div className="modal-title">Plugin-Logs</div><div className="modal-subtitle">{logs.plugin.name}</div></div><button className="icon-button" onClick={() => setLogs(null)}><X size={19} /></button></div><div className="log-list">{logs.entries.map((entry) => <div className={`log-row ${entry.level}`} key={entry.id}><time>{new Date(entry.createdAt).toLocaleTimeString('de-DE')}</time><span className="log-level">{entry.level}</span><span className="log-message">{entry.message}</span></div>)}</div></section></div>}
  </>;
}

export function TeamPage({ accounts, currentUser }) {
  const { notice, setNotice, busy, run } = usePageNotice();
  const [users, setUsers] = useState([]);
  const [devices, setDevices] = useState([]);
  const [permissions, setPermissions] = useState([]);
  const [audit, setAudit] = useState([]);
  const [role, setRole] = useState('viewer');
  const [selectedAccounts, setSelectedAccounts] = useState([]);
  const [invite, setInvite] = useState(null);

  const load = async () => {
    const [userData, deviceData, permissionData, auditData] = await Promise.all([
      api('/api/team/users'), api('/api/team/devices'), api('/api/team/permissions'), api('/api/team/audit?limit=80')
    ]);
    setUsers(userData.users); setDevices(deviceData.devices); setPermissions(permissionData.permissions); setAudit(auditData.logs);
  };
  useEffect(() => { load().catch((error) => setNotice(error.message)); }, []);

  const createInvite = (event) => {
    event.preventDefault();
    run(async () => {
      const result = await api('/api/team/invitations', { method: 'POST', body: JSON.stringify({ role, accountIds: role === 'admin' ? [] : selectedAccounts, expiresInHours: 24 }) });
      setInvite({ ...result, url: `${window.location.origin}/?invite=${encodeURIComponent(result.invite)}` });
      await load();
    }, 'Einladung erstellt.');
  };

  const updateDevice = (device, approved, revoked = false) => run(async () => {
    await api(`/api/team/devices/${device.id}`, { method: 'PATCH', body: JSON.stringify({ approved, revoked }) });
    await load();
  }, revoked ? 'Gerät widerrufen.' : approved ? 'Gerät freigegeben.' : 'Gerätefreigabe zurückgenommen.');

  const updateUser = (user, payload) => run(async () => {
    await api(`/api/team/users/${user.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
    await load();
  }, 'Benutzer aktualisiert.');

  const savePermission = (user, account, key, value) => {
    const existing = permissions.find((item) => item.userId === user.id && item.accountId === account.id) || { canRead: false, canLogs: false, canStart: false, canStop: false };
    const next = { canRead: existing.canRead, canLogs: existing.canLogs, canStart: existing.canStart, canStop: existing.canStop, [key]: value };
    if (key === 'canRead' && !value) next.canLogs = false;
    if (user.role === 'viewer') { next.canStart = false; next.canStop = false; }
    return run(async () => {
      await api(`/api/team/permissions/${user.id}/${account.id}`, { method: 'PUT', body: JSON.stringify(next) });
      await load();
    }, 'Account-Freigabe gespeichert.');
  };

  const copyInvite = async () => {
    try { await navigator.clipboard.writeText(invite.url); setNotice('Einladungslink kopiert.'); }
    catch { setNotice('Link kopieren nicht möglich. Markiere den Link und kopiere ihn manuell.'); }
  };

  const roleOptions = currentUser.role === 'owner' ? ['admin', 'operator', 'viewer'] : ['operator', 'viewer'];
  return <>
    <section className="page-heading"><div><div className="eyebrow"><span className="eyebrow-line" />ACCESS CONTROL</div><h1>Team und Geräte</h1><p>Benutzer, neue Browsergeräte und einzelne Bot-Freigaben verwalten.</p></div><button className="button secondary" onClick={() => run(load, 'Teamdaten aktualisiert.')} disabled={busy}><RefreshCw size={15} />Aktualisieren</button></section>
    {notice && <div className="inline-notice" role="status">{notice}<button className="icon-button" onClick={() => setNotice('')}><X size={15} /></button></div>}
    <div className="management-grid">
      <Panel title="Benutzer einladen" subtitle="Einladungen laufen nach 24 Stunden ab" icon={Plus}>
        <form className="team-invite-form" onSubmit={createInvite}><label>Rolle<select value={role} onChange={(event) => setRole(event.target.value)}>{roleOptions.map((item) => <option key={item} value={item}>{item}</option>)}</select></label>
          {role !== 'admin' && <fieldset><legend>Freigegebene Accounts</legend>{accounts.map((account) => <label className="check-line" key={account.id}><input type="checkbox" checked={selectedAccounts.includes(account.id)} onChange={(event) => setSelectedAccounts((current) => event.target.checked ? [...current, account.id] : current.filter((id) => id !== account.id))} />{account.playerName || account.alias}</label>)}</fieldset>}
          <button className="button primary" disabled={busy || (role !== 'admin' && !selectedAccounts.length)}><Plus size={15} />Einladung erstellen</button>
        </form>
        {invite && <div className="invite-result"><strong>Einladung erstellt</strong><input readOnly value={invite.url} onFocus={(event) => event.target.select()} /><button className="button secondary" onClick={copyInvite}>Link kopieren</button><small>Gültig bis {new Date(invite.expiresAt).toLocaleString('de-DE')}. Zeige den Link nur der eingeladenen Person.</small></div>}
      </Panel>
      <Panel title="Browsergeräte" subtitle="Neue Geräte müssen von Admin oder Owner freigegeben werden" icon={LockKeyhole}>
        <div className="team-list">{devices.length ? devices.map((device) => <article className="team-row" key={device.id}><div><strong>{device.label}</strong><p>{device.username} · zuletzt {device.lastSeenAt ? new Date(device.lastSeenAt).toLocaleString('de-DE') : 'noch nie'}</p><small>{device.revokedAt ? 'Widerrufen' : device.approved ? 'Freigegeben' : 'Wartet auf Freigabe'}</small></div><div className="inline-actions">{!device.revokedAt && <button className="button secondary" onClick={() => updateDevice(device, !device.approved)} disabled={busy}>{device.approved ? 'Sperren' : 'Freigeben'}</button>}{!device.revokedAt && <button className="button danger" onClick={() => updateDevice(device, false, true)} disabled={busy} title="Gerät widerrufen"><Trash2 size={14} /></button>}</div></article>) : <div className="empty-inline">Noch keine Browsergeräte.</div>}</div>
      </Panel>
      <Panel title="Benutzer und Rollen" subtitle="Owner, Admin, Operator und Viewer" icon={Users}>
        <div className="team-list">{users.map((user) => <article className="team-row" key={user.id}><div><strong>{user.displayName} <span>@{user.username}</span></strong><p>{user.role}{user.disabled ? ' · deaktiviert' : ' · aktiv'}</p></div>{user.role !== 'owner' && user.id !== currentUser.id && <div className="inline-actions"><select value={user.role} onChange={(event) => updateUser(user, { role: event.target.value })} disabled={busy || (currentUser.role !== 'owner' && user.role === 'admin')}>{(currentUser.role === 'owner' ? ['admin', 'operator', 'viewer'] : ['operator', 'viewer']).map((item) => <option key={item}>{item}</option>)}</select><button className="button secondary" onClick={() => updateUser(user, { disabled: !user.disabled })} disabled={busy}>{user.disabled ? 'Aktivieren' : 'Deaktivieren'}</button></div>}</article>)}</div>
      </Panel>
      <Panel title="Audit-Protokoll" subtitle="Anmeldungen, Freigaben und Bot-Steuerung" icon={Activity}>
        <div className="audit-list">{audit.map((entry) => <div className="audit-row" key={entry.id}><time>{new Date(entry.createdAt).toLocaleString('de-DE')}</time><strong>{entry.action}</strong><span>{entry.resource || '—'}</span><small>{users.find((user) => user.id === entry.userId)?.username || (entry.userId ? 'Benutzer' : 'System')} · {entry.ipAddress || 'lokal'}</small></div>)}{!audit.length && <div className="empty-inline">Noch keine Ereignisse protokolliert.</div>}</div>
      </Panel>
    </div>
    <Panel title="Individuelle Account-Berechtigungen" subtitle="Jede Freigabe gilt nur für einen Benutzer und einen einzelnen Account" icon={ShieldCheck} className="management-wide">
      <div className="permission-table-wrap"><table className="permission-table"><thead><tr><th>Benutzer</th><th>Account</th><th>Lesen</th><th>Logs</th><th>Starten</th><th>Stoppen</th></tr></thead><tbody>
        {users.filter((user) => ['operator', 'viewer'].includes(user.role)).flatMap((user) => accounts.map((account) => {
          const value = permissions.find((item) => item.userId === user.id && item.accountId === account.id) || {};
          return <tr key={`${user.id}-${account.id}`}><td>{user.username} <small>{user.role}</small></td><td>{account.playerName || account.alias}</td>{[['canRead','Lesen'],['canLogs','Logs'],['canStart','Starten'],['canStop','Stoppen']].map(([key,label]) => <td key={key}><input aria-label={`${label} für ${user.username} und ${account.alias}`} type="checkbox" checked={Boolean(value[key])} disabled={busy || user.disabled || (user.role === 'viewer' && (key === 'canStart' || key === 'canStop'))} onChange={(event) => savePermission(user, account, key, event.target.checked)} /></td>)}</tr>;
        }))}
      </tbody></table>{!users.some((user) => ['operator','viewer'].includes(user.role)) && <div className="empty-inline">Erstelle zuerst einen Operator oder Viewer.</div>}</div>
    </Panel>
  </>;
}
