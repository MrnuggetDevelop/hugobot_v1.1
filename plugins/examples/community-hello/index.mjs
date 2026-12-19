export async function activate(api) {
  await api.notifications.send('Community Hello ist aktiv.');
  api.log.info('Community Hello wurde über die öffentliche Plugin-API aktiviert.');
  return async () => {
    api.log.info('Community Hello wird beendet.');
  };
}
