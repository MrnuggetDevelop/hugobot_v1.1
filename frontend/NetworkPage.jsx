import { useEffect, useState } from 'react';
import { Activity, Plus, RefreshCw, Shield, Wifi, Power, Trash2, Globe } from 'lucide-react';

async function request(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }
  });
  if (response.status === 204) return null;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Netzwerkanfrage fehlgeschlagen.');
  return data;
}

export function NetworkPage() {
  const [state, setState] = useState(null);
  const [name, setName] = useState('');
  const [protocol, setProtocol] = useState('wireguard');
  const [configPath, setConfigPath] = useState('');
  const [location, setLocation] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [ipResults, setIpResults] = useState({});

  const load = async () => {
    try { setState(await request('/api/network')); setError(''); }
    catch (failure) { setError(failure.message); }
  };
  useEffect(() => { void load(); }, []);

  const run = async (operation) => {
    setBusy(true);
    setError('');
    try { await operation(); await load(); }
    catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  };

  const checkIp = async (profileId, family) => {
    setBusy(true);
    setError('');
    try {
      const { result } = await request(`/api/network/profiles/${profileId}/public-ip`, { method: 'POST', body: JSON.stringify({ family }) });
      setIpResults((current) => ({ ...current, [profileId]: { ...(current[profileId] || {}), [family]: result } }));
    } catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  };

  const scanLocalConfigs = () => void run(async () => {
    const { result } = await request('/api/network/import-local', { method: 'POST' });
    setNotice(`${result.imported.length} WireGuard-Profile importiert, ${result.skipped.length} übersprungen.`);
  });

  const add = (event) => {
    event.preventDefault();
    void run(async () => {
      await request('/api/network/profiles', {
        method: 'POST',
        body: JSON.stringify({ name, protocol, configPath, location })
      });
      setName('');
      setConfigPath('');
    });
  };

  return <>
    <section className="page-heading">
      <div>
        <div className="eyebrow"><span className="eyebrow-line" />CORE NETWORK ROUTING</div>
        <h1>Network Manager</h1>
        <p>WireGuard-Exits verwalten und Bots einzeln einem Netzwerkpfad zuweisen. Ohne Zuweisung verwenden Bots die normale Systemroute.</p>
      </div>
      <div className="heading-actions">
        <button className="button secondary" disabled={busy} onClick={scanLocalConfigs}><Shield size={15} />Lokale WireGuard-Dateien importieren</button>
        <button className="button secondary" onClick={load}><RefreshCw size={15} />Aktualisieren</button>
      </div>
    </section>

    {error && <div className="inline-error">{error}</div>}
    {notice && <div className="settings-panel" role="status">{notice}</div>}
    <div className="management-grid">
      <section className="settings-panel">
        <div className="settings-panel-head">
          <span className="settings-icon"><Activity size={18} /></span>
          <div>
            <h2>Systemstatus</h2>
            <p>{state?.platform || 'Prüfe…'} · WireGuard {state?.components?.wireguard ? 'bereit' : 'fehlt'} · OpenVPN {state?.components?.openvpn ? 'bereit' : 'fehlt'}</p>
            {state?.components?.openvpnPath && <small>OpenVPN: {state.components.openvpnPath}</small>}
          </div>
        </div>
        <p>Profile: {state?.profiles?.length || 0} · aktive Tunnel: {state?.profiles?.filter((profile) => profile.status === 'connected').length || 0}</p>
        {state?.components?.openvpnAdapters?.length > 0 && <small>OpenVPN-Adapter: {state.components.openvpnAdapters.map((adapter) => `${adapter.name} (${adapter.driver})`).join(' · ')}</small>}
        {state?.components?.openvpnServices?.length > 0 && <small>OpenVPN-Dienste: {state.components.openvpnServices.map((service) => `${service.name}: ${service.status}`).join(' · ')}</small>}
      </section>

      <section className="settings-panel">
        <div className="settings-panel-head">
          <span className="settings-icon"><Plus size={18} /></span>
          <div><h2>WireGuard-Exit hinzufügen</h2><p>Für spätere VPS-Tunnel; Konfigurationsdatei bleibt lokal auf diesem Gerät.</p>{state?.components?.wireguardImportDirectory&&<small>WireGuard-Importordner: {state.components.wireguardImportDirectory}</small>}</div>
        </div>
        <form className="settings-fields" onSubmit={add}>
          <label>Name<input value={name} onChange={(event) => setName(event.target.value)} required maxLength={48} /></label>
          <label>Protokoll<select value={protocol} onChange={(event) => setProtocol(event.target.value)}><option value="wireguard">WireGuard (.conf)</option><option value="openvpn">OpenVPN (.ovpn)</option></select></label>
          <label className="full-field">Vollständiger lokaler Dateipfad<input value={configPath} onChange={(event) => setConfigPath(event.target.value)} required placeholder="C:\Users\…\vpn-profile.conf" /></label>
          <label>Standort<input value={location} onChange={(event) => setLocation(event.target.value)} maxLength={80} /></label>
          <button className="button primary" disabled={busy}><Plus size={15} />Profil importieren</button>
        </form>
      </section>

      <section className="settings-panel management-wide">
        <div className="settings-panel-head">
          <span className="settings-icon"><Wifi size={18} /></span>
          <div><h2>WireGuard-Exitprofile</h2><p>Konfigurationen werden lokal kopiert; Schlüssel werden nicht protokolliert.</p></div>
        </div>
        <div className="team-list">
          {state?.profiles?.map((profile) => <article className="team-row" key={profile.id}>
            <div>
              <strong>{profile.name}</strong>
              <p>{profile.protocol} · {profile.location || 'Standort unbekannt'} · {profile.status}{profile.connectedAt ? ` seit ${new Date(profile.connectedAt).toLocaleString('de-DE')}` : ''}</p>
              {profile.lastError && <small>{profile.lastError}</small>}
              {ipResults[profile.id]?.ipv4 && <p>Öffentliche IPv4: <strong>{ipResults[profile.id].ipv4.ip}</strong> · geprüft {new Date(ipResults[profile.id].ipv4.checkedAt).toLocaleTimeString('de-DE')}</p>}
              {ipResults[profile.id]?.ipv6 && <p>Öffentliche IPv6: <strong>{ipResults[profile.id].ipv6.ip}</strong> · geprüft {new Date(ipResults[profile.id].ipv6.checkedAt).toLocaleTimeString('de-DE')}</p>}
              {(profile.status === 'connected' || profile.protocol === 'openvpn') && <label className="network-interface-picker">
                VPN-Adapter
                <select value={profile.interfaceAlias || ''} disabled={busy} onChange={(event) => void run(() => request(`/api/network/profiles/${profile.id}/interface`, {
                  method: 'PATCH', body: JSON.stringify({ interfaceAlias: event.target.value || null })
                }))}>
                  <option value="">Adapter auswählen</option>
                  {state?.interfaces?.filter((adapter) => profile.protocol === 'openvpn'
                    ? /openvpn|tap|dco/i.test(`${adapter.name} ${adapter.description}`)
                    : /wireguard|wintun/i.test(`${adapter.name} ${adapter.description}`))
                    .map((adapter) => <option key={adapter.name} value={adapter.name}>{adapter.name} · {adapter.description} · {adapter.status}</option>)}
                </select>
              </label>}
            </div>
            <div className="inline-actions">
              {profile.status === 'connected' && profile.interfaceAlias && <>
                <button className="button secondary" disabled={busy} onClick={() => checkIp(profile.id, 'ipv4')}><Globe size={14} />IPv4 prüfen</button>
                <button className="button secondary" disabled={busy} onClick={() => checkIp(profile.id, 'ipv6')}><Globe size={14} />IPv6 prüfen</button>
              </>}
              {profile.status === 'connected'
                ? <button className="button secondary" disabled={busy} onClick={() => void run(() => request(`/api/network/profiles/${profile.id}/disconnect`, { method: 'POST' }))}><Power size={14} />Trennen</button>
                : <button className="button primary" disabled={busy} onClick={() => void run(() => request(`/api/network/profiles/${profile.id}/connect`, { method: 'POST' }))}><Power size={14} />Verbinden</button>}
              <button className="button danger" disabled={busy || profile.status === 'connected'} onClick={() => void run(() => request(`/api/network/profiles/${profile.id}`, { method: 'DELETE' }))}><Trash2 size={14} /></button>
            </div>
          </article>)}
          {!state?.profiles?.length && <div className="empty-inline">Noch keine Profile importiert.</div>}
        </div>
      </section>

      <section className="settings-panel management-wide"><Shield size={17} /> Bots ohne zugewiesenen Exit nutzen die normale Systemroute. Ein Bot mit zugewiesenem, nicht verbundenem WireGuard-Exit startet aus Sicherheitsgründen nicht. VPS-Erstellung und Tunnelkonfiguration folgen erst, wenn VPS-Zugang vorhanden ist.</section>
    </div>
  </>;
}
