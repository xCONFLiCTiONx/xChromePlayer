const APP_URL = 'app.html';

async function openPlayer() {
  const url = chrome.runtime.getURL(APP_URL);
  const windows = await chrome.windows.getAll({ populate: true });
  const existing = windows.find(w => (w.tabs || []).some(t => t.url === url));
  if (existing) {
    await chrome.windows.update(existing.id, { focused: true });
    const tab = existing.tabs.find(t => t.url === url);
    if (tab) await chrome.tabs.update(tab.id, { active: true });
    return;
  }
  await chrome.windows.create({
    url,
    type: 'popup',
    width: 1180,
    height: 760,
    focused: true
  });
}

chrome.action.onClicked.addListener(() => openPlayer());
chrome.commands.onCommand.addListener(command => {
  if (command === 'open-player') openPlayer();
});