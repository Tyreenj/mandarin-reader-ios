// The app frame shared by every signed-in screen: a sidebar on iPad (a narrow rail in portrait),
// a tab bar on small windows. Included as the first thing in <body>, so it's there at first paint.
(function () {
  const SECTIONS = [
    ['dashboard', 'Home', 'home'],
    ['catalogue', 'Library', 'library'],
    ['words', 'Vocabulary', 'cards'],
    ['write', 'Write', 'pencil'],
    ['drills', 'Drills', 'headphones'],
    ['grammar', 'Grammar', 'grammar'],
    ['chat', 'Chat', 'chat'],
    ['talk', 'Talk', 'mic'],
    ['stats', 'Progress', 'chart'],
  ];
  const TABS = ['dashboard', 'catalogue', 'words', 'drills'];      // the rest sit under "More"
  const page = (location.pathname.split('/').pop() || 'index.html').replace(/\.html$/, '');
  const current = { book: 'catalogue', 'grammar-detail': 'grammar' }[page] || page;

  const item = ([id, label, icon]) =>
    `<a class="nav-item${id === current ? ' current' : ''}" href="${id}.html"${id === current ? ' aria-current="page"' : ''}><i class="ic ic-${icon}"></i><span>${label}</span></a>`;
  const settings = ['settings', 'Settings', 'gear'];

  document.body.classList.add('has-shell');
  document.body.insertAdjacentHTML('afterbegin', `
    <nav class="sidebar" aria-label="Main">
      <a class="brand" href="dashboard.html" aria-label="读中文: home"><span class="brand-mark" aria-hidden="true"></span><span class="brand-name">读中文</span></a>
      <div class="nav-links">${SECTIONS.map(item).join('')}</div>
      <div class="nav-foot">${item(settings)}</div>
    </nav>
    <nav class="tabbar" aria-label="Main">
      ${SECTIONS.filter((s) => TABS.includes(s[0])).map(item).join('')}
      <button type="button" class="nav-item${TABS.includes(current) ? '' : ' current'}" id="moreBtn"><i class="ic ic-more"></i><span>More</span></button>
    </nav>`);

  document.getElementById('moreBtn').addEventListener('click', () => {
    const sheet = UI.sheet('More');
    sheet.body.innerHTML = `<div class="more-list">${SECTIONS.filter((s) => !TABS.includes(s[0])).map(item).join('')}${item(settings)}</div>`;
  });
})();
