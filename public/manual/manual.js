(() => {
  const root = document.documentElement;
  const body = document.body;
  const sidebar = document.getElementById('sidebar');
  const menuButton = document.getElementById('menuButton');
  const closeMenuButton = document.getElementById('closeMenuButton');
  const sidebarScrim = document.getElementById('sidebarScrim');
  const searchInput = document.getElementById('manualSearch');
  const searchResult = document.getElementById('searchResult');
  const nav = document.getElementById('manualNav');
  const printButton = document.getElementById('printButton');
  const backToTop = document.getElementById('backToTop');
  const backLink = document.getElementById('backLink');
  const themeColor = document.querySelector('meta[name="theme-color"]');
  const navLinks = [...nav.querySelectorAll('a[href^="#"]')];
  const sections = [...document.querySelectorAll('.manual-section[id]')];
  const themeButtons = [...document.querySelectorAll('.theme-button')];
  const anatomyFrames = [...document.querySelectorAll('[data-anatomy-frame]')];

  const syncAnatomyTheme = (theme) => {
    anatomyFrames.forEach((frame) => {
      frame.contentWindow?.postMessage({ type: 'tote-manual-theme', theme }, '*');
    });
  };

  const openMenu = () => {
    body.classList.add('nav-open');
    menuButton.setAttribute('aria-expanded', 'true');
    window.setTimeout(() => searchInput.focus(), 80);
  };

  const closeMenu = ({ restoreFocus = false } = {}) => {
    body.classList.remove('nav-open');
    menuButton.setAttribute('aria-expanded', 'false');
    if (restoreFocus && window.innerWidth <= 900) menuButton.focus();
  };

  menuButton.addEventListener('click', openMenu);
  closeMenuButton.addEventListener('click', () => closeMenu({ restoreFocus: true }));
  sidebarScrim.addEventListener('click', () => closeMenu({ restoreFocus: true }));
  navLinks.forEach((link) => link.addEventListener('click', () => closeMenu()));

  const savedTheme = localStorage.getItem('tote-manual-theme');
  const preferredDark = window.matchMedia('(prefers-color-scheme: dark)').matches;

  const applyTheme = (theme) => {
    const isDark = theme === 'dark';
    root.dataset.theme = isDark ? 'dark' : 'light';
    localStorage.setItem('tote-manual-theme', root.dataset.theme);
    themeColor?.setAttribute('content', isDark ? '#07121b' : '#14263a');
    themeButtons.forEach((button) => {
      button.setAttribute('aria-label', isDark ? 'Switch to light theme' : 'Switch to dark theme');
      const label = button.querySelector('.theme-label');
      if (label) label.textContent = isDark ? 'Light theme' : 'Dark theme';
    });
    syncAnatomyTheme(root.dataset.theme);
  };

  applyTheme(savedTheme || (preferredDark ? 'dark' : 'light'));
  anatomyFrames.forEach((frame) => frame.addEventListener('load', () => syncAnatomyTheme(root.dataset.theme)));
  window.addEventListener('message', (event) => {
    if (event.data?.type !== 'tote-anatomy-height') return;
    anatomyFrames.forEach((frame) => {
      if (frame.contentWindow === event.source) frame.style.height = `${Math.ceil(event.data.height)}px`;
    });
  });
  themeButtons.forEach((button) => button.addEventListener('click', () => {
    applyTheme(root.dataset.theme === 'dark' ? 'light' : 'dark');
  }));

  const from = new URLSearchParams(window.location.search).get('from');
  if (from && from.startsWith('/') && !from.startsWith('//')) backLink.href = from;

  printButton.addEventListener('click', () => window.print());
  backToTop.addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));
  window.addEventListener('scroll', () => {
    backToTop.classList.toggle('visible', window.scrollY > 700);
  }, { passive: true });

  const setActiveLink = (id) => {
    navLinks.forEach((link) => {
      const active = link.getAttribute('href') === `#${id}`;
      link.classList.toggle('active', active);
      if (active) link.setAttribute('aria-current', 'location');
      else link.removeAttribute('aria-current');
    });
  };

  const observer = new IntersectionObserver((entries) => {
    const visible = entries
      .filter((entry) => entry.isIntersecting)
      .sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];
    if (visible) setActiveLink(visible.target.id);
  }, {
    rootMargin: '-18% 0px -65% 0px',
    threshold: [0.02, 0.12, 0.3]
  });

  sections.forEach((section) => observer.observe(section));

  const normalize = (value) => value.toLowerCase().replace(/\s+/g, ' ').trim();

  const clearSearch = () => {
    sections.forEach((section) => {
      section.classList.remove('search-hidden', 'search-match');
      section.querySelectorAll('details[data-search-opened="true"]').forEach((detail) => {
        detail.open = false;
        delete detail.dataset.searchOpened;
      });
    });
    navLinks.forEach((link) => { link.hidden = false; });
    searchResult.textContent = '';
  };

  const runSearch = () => {
    const query = normalize(searchInput.value);
    if (!query) {
      clearSearch();
      return;
    }

    let matches = 0;
    sections.forEach((section) => {
      const searchable = normalize(`${section.dataset.searchTitle || ''} ${section.textContent}`);
      const matched = searchable.includes(query);
      section.classList.toggle('search-hidden', !matched);
      section.classList.toggle('search-match', matched);
      if (matched) {
        matches += 1;
        section.querySelectorAll('details').forEach((detail) => {
          if (normalize(detail.textContent).includes(query) && !detail.open) {
            detail.open = true;
            detail.dataset.searchOpened = 'true';
          }
        });
      }
    });

    navLinks.forEach((link) => {
      const section = document.getElementById(link.getAttribute('href').slice(1));
      link.hidden = Boolean(section?.classList.contains('search-hidden'));
    });

    searchResult.textContent = matches === 1 ? '1 matching section' : `${matches} matching sections`;
  };

  searchInput.addEventListener('input', runSearch);
  searchInput.addEventListener('search', runSearch);

  const lightDemo = document.querySelector('[data-light-demo]');

  if (lightDemo) {
    const patternData = {
      machine: {
        fast: {
          title: 'Dispensing ice or water',
          state: 'DISPENSING_ICE / DISPENSING_WATER',
          timing: '250 ms on, then 250 ms off.',
          meaning: 'Ice or water is actively dispensing.',
          action: 'Keep the tote centered. Press START only if you need to pause.',
          cycle: '500 ms',
          ticks: [1, 0]
        },
        medium: {
          title: 'Settling after dispensing',
          state: 'SETTLING_ICE / SETTLING_WATER',
          timing: '500 ms on, then 500 ms off.',
          meaning: 'The dispenser is off while the measured weight becomes stable.',
          action: 'Wait. Do not touch or move the tote, and do not press START.',
          cycle: '1 second',
          ticks: [1, 1, 0, 0]
        },
        short: {
          title: 'Paused by the operator',
          state: 'PAUSED',
          timing: 'A 500 ms flash, then 2.5 seconds off.',
          meaning: 'Dispensing stopped after START was pressed during ice or water flow.',
          action: 'Correct the tote or process issue, then press START once to resume.',
          cycle: '3 seconds',
          ticks: [1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
        },
        slow: {
          title: 'Waiting for the Tote ID',
          state: 'WAITING_TOTE_ID',
          timing: '1 second on, then 1 second off.',
          meaning: 'Dispensing is finished and the controller is waiting for the tote QR.',
          action: 'Scan the QR attached to the tote on the scale.',
          cycle: '2 seconds',
          ticks: [1, 1, 1, 1, 0, 0, 0, 0]
        },
        solid: {
          title: 'Cycle completed',
          state: 'COMPLETED',
          timing: 'The light remains on continuously.',
          meaning: 'The Tote ID was accepted and the cycle reached its completed state.',
          action: 'Confirm the saved record before moving the tote onward.',
          cycle: 'Continuous',
          ticks: [1, 1, 1, 1]
        },
        error: {
          title: 'Canceled or error',
          state: 'CANCELED / ERROR',
          timing: 'Three 250 ms flashes, separated by 250 ms, then 3.75 seconds off.',
          meaning: 'The cycle was canceled or the controller requires intervention.',
          action: 'Read the screen, inspect the machine, and correct the cause before restarting.',
          cycle: '5 seconds',
          ticks: [1, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
        },
        off: {
          title: 'Idle and ready',
          state: 'IDLE',
          timing: 'The light remains off.',
          meaning: 'No automatic cycle is active.',
          action: 'Place and center a tote, then begin only when the screen is ready.',
          cycle: 'No cycle',
          ticks: [0, 0, 0, 0]
        }
      },
      ble: {
        solid: {
          title: 'QR reader connected',
          state: 'CONNECTED',
          timing: 'The light remains on continuously.',
          meaning: 'The BLE QR reader is connected and ready.',
          action: 'Scan only when the machine requests a Tote ID.',
          cycle: 'Continuous',
          ticks: [1, 1, 1, 1]
        },
        slow: {
          title: 'Searching for the QR reader',
          state: 'SCANNING / CONNECTING / LOST',
          timing: '1 second on, then 1 second off.',
          meaning: 'The controller is scanning, connecting, or trying to recover a lost BLE link.',
          action: 'Wait for a solid light. Use the browser camera fallback if the link does not recover.',
          cycle: '2 seconds',
          ticks: [1, 1, 1, 1, 0, 0, 0, 0]
        },
        off: {
          title: 'QR reader not initialized',
          state: 'IDLE',
          timing: 'The light remains off.',
          meaning: 'The BLE reader connection process has not started.',
          action: 'Use the screen state to confirm whether the station is ready for QR input.',
          cycle: 'No cycle',
          ticks: [0, 0, 0, 0]
        }
      }
    };

    const selectedPatterns = { machine: 'fast', ble: 'solid' };
    const channelTabs = [...lightDemo.querySelectorAll('[data-light-channel]')];
    const patternGroups = [...lightDemo.querySelectorAll('[data-pattern-group]')];
    const cabinetLamps = [...lightDemo.querySelectorAll('[data-cabinet-lamp]')];
    const patternTitle = document.getElementById('lightPatternTitle');
    const patternState = document.getElementById('lightPatternState');
    const patternTiming = document.getElementById('lightPatternTiming');
    const patternMeaning = document.getElementById('lightPatternMeaning');
    const patternAction = document.getElementById('lightPatternAction');
    const patternCycle = document.getElementById('lightPatternCycle');
    const patternTicks = document.getElementById('lightPatternTicks');
    const restartPatternButton = document.getElementById('restartLightPattern');
    let activeChannel = 'machine';

    const restartLamp = (lamp, pattern) => {
      lamp.classList.remove(`pattern-${pattern}`);
      void lamp.offsetWidth;
      lamp.classList.add(`pattern-${pattern}`);
    };

    const renderExplanation = () => {
      const pattern = selectedPatterns[activeChannel];
      const details = patternData[activeChannel][pattern];
      patternTitle.textContent = details.title;
      patternState.textContent = details.state;
      patternTiming.textContent = details.timing;
      patternMeaning.textContent = details.meaning;
      patternAction.textContent = details.action;
      patternCycle.textContent = details.cycle;
      patternTicks.style.setProperty('--tick-count', details.ticks.length);
      patternTicks.replaceChildren(...details.ticks.map((isOn) => {
        const tick = document.createElement('span');
        if (isOn) tick.className = 'is-on';
        return tick;
      }));
    };

    const selectChannel = (channel, { focus = false } = {}) => {
      activeChannel = channel;
      channelTabs.forEach((tab) => {
        const active = tab.dataset.lightChannel === channel;
        tab.classList.toggle('is-active', active);
        tab.setAttribute('aria-selected', String(active));
        tab.tabIndex = active ? 0 : -1;
        if (active && focus) tab.focus();
      });
      patternGroups.forEach((group) => {
        group.hidden = group.dataset.patternGroup !== channel;
      });
      cabinetLamps.forEach((lamp) => {
        lamp.classList.toggle('is-focused', lamp.dataset.cabinetLamp === channel);
      });
      renderExplanation();
    };

    const selectPattern = (channel, pattern) => {
      selectedPatterns[channel] = pattern;
      const group = lightDemo.querySelector(`[data-pattern-group="${channel}"]`);
      group.querySelectorAll('[data-pattern]').forEach((button) => {
        const active = button.dataset.pattern === pattern;
        button.classList.toggle('is-active', active);
        button.setAttribute('aria-pressed', String(active));
      });
      const lamp = lightDemo.querySelector(`[data-cabinet-lamp="${channel}"]`);
      [...lamp.classList].filter((name) => name.startsWith('pattern-')).forEach((name) => lamp.classList.remove(name));
      restartLamp(lamp, pattern);
      renderExplanation();
    };

    channelTabs.forEach((tab, index) => {
      tab.addEventListener('click', () => selectChannel(tab.dataset.lightChannel));
      tab.addEventListener('keydown', (event) => {
        if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
        event.preventDefault();
        const direction = event.key === 'ArrowRight' ? 1 : -1;
        const nextIndex = (index + direction + channelTabs.length) % channelTabs.length;
        selectChannel(channelTabs[nextIndex].dataset.lightChannel, { focus: true });
      });
    });

    patternGroups.forEach((group) => {
      group.querySelectorAll('[data-pattern]').forEach((button) => {
        button.addEventListener('click', () => selectPattern(group.dataset.patternGroup, button.dataset.pattern));
      });
    });

    restartPatternButton.addEventListener('click', () => {
      const lamp = lightDemo.querySelector(`[data-cabinet-lamp="${activeChannel}"]`);
      restartLamp(lamp, selectedPatterns[activeChannel]);
    });

    selectChannel(activeChannel);
  }

  document.addEventListener('keydown', (event) => {
    const activeElement = document.activeElement;
    const typing = activeElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeElement.tagName);

    if (event.key === '/' && !typing) {
      event.preventDefault();
      if (window.innerWidth <= 900) openMenu();
      searchInput.focus();
      return;
    }

    if (event.key !== 'Escape') return;

    if (body.classList.contains('nav-open')) {
      closeMenu({ restoreFocus: true });
    } else if (activeElement === searchInput && searchInput.value) {
      searchInput.value = '';
      clearSearch();
    }
  });

  window.addEventListener('resize', () => {
    if (window.innerWidth > 900) closeMenu();
  });

  setActiveLink(window.location.hash.slice(1) || 'overview');
})();
