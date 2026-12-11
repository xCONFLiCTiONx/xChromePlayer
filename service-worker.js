const APP_URL = 'app.html';

async function openPlayer() {
  try {
    const url = chrome.runtime.getURL(APP_URL);
    const windows = await chrome.windows.getAll({ populate: true });
    const existing = windows.find(w => (w.tabs || []).some(t => t.url === url));
    if (existing) {
      const updateInfo = { focused: true };
      if (existing.state !== 'maximized' && existing.state !== 'fullscreen') {
        updateInfo.state = 'maximized';
      }
      await chrome.windows.update(existing.id, updateInfo);
      const tab = existing.tabs.find(t => t.url === url);
      if (tab) await chrome.tabs.update(tab.id, { active: true });
      return;
    }

    const created = await chrome.windows.create({
      url,
      type: 'popup',
      state: 'maximized',
      focused: true
    });

    if (created?.id && created.state !== 'maximized') {
      await chrome.windows.update(created.id, { state: 'maximized', focused: true });
    }
  } catch (error) {
    console.error('Failed to open xChromePlayer:', error);
  }
}

chrome.action.onClicked.addListener(() => {
  void openPlayer();
});

chrome.commands.onCommand.addListener(command => {
  if (command === 'open-player') {
    void openPlayer();
  }
});
