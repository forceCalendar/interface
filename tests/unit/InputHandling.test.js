import '../../src/components/ForceCalendar.js';
import { DOMUtils } from '../../src/utils/DOMUtils.js';
import { StyleUtils } from '../../src/utils/StyleUtils.js';

const flush = () => new Promise(r => setTimeout(r, 20));

describe('DOMUtils.escapeHTML', () => {
  test('escapes quotes so a value cannot close a quoted attribute', () => {
    expect(DOMUtils.escapeHTML(`a"b'c<d>e&f`)).toBe('a&quot;b&#39;c&lt;d&gt;e&amp;f');
  });

  test('turns null and undefined into an empty string and stringifies the rest', () => {
    expect(DOMUtils.escapeHTML(null)).toBe('');
    expect(DOMUtils.escapeHTML(undefined)).toBe('');
    expect(DOMUtils.escapeHTML(42)).toBe('42');
  });
});

describe('event ids in rendered markup', () => {
  const hostileId = 'evt" onmouseover="window.__fcInjected = true" data-x="';
  let el;

  afterEach(() => {
    el.remove();
    delete window.__fcInjected;
  });

  const mount = async (view, event) => {
    el = document.createElement('forcecal-main');
    el.setAttribute('view', view);
    el.setAttribute('date', '2026-07-15T12:00:00');
    document.body.appendChild(el);
    await flush();
    el.addEvent(event);
    await flush();
    return [...el.shadowRoot.querySelectorAll('.fc-event')];
  };

  const timed = {
    id: hostileId,
    title: 'Timed',
    start: new Date(2026, 6, 15, 10, 0),
    end: new Date(2026, 6, 15, 11, 0)
  };
  const allDay = {
    id: hostileId,
    title: 'All day',
    start: new Date(2026, 6, 15),
    end: new Date(2026, 6, 15),
    allDay: true
  };

  test.each([
    ['month', timed],
    ['week', timed],
    ['day', timed],
    ['week', allDay],
    ['day', allDay]
  ])('%s view keeps a quoted id inside data-event-id', async (view, event) => {
    const chips = await mount(view, event);

    expect(chips.length).toBeGreaterThan(0);
    for (const chip of chips) {
      expect(chip.dataset.eventId).toBe(hostileId);
      expect(chip.hasAttribute('onmouseover')).toBe(false);
      expect(chip.hasAttribute('data-x')).toBe(false);
    }
  });
});

describe('height attribute', () => {
  let el;

  afterEach(() => el.remove());

  const hostStyle = async height => {
    el = document.createElement('forcecal-main');
    if (height !== undefined) el.setAttribute('height', height);
    document.body.appendChild(el);
    await flush();
    return [...el.shadowRoot.querySelectorAll('style')].map(style => style.textContent).join('\n');
  };

  test.each([
    [undefined, '800px'],
    ['600px', '600px'],
    ['600', '600px'],
    ['80vh', '80vh'],
    ['100%', '100%'],
    ['calc(100vh - 64px)', 'calc(100vh - 64px)'],
    ['var(--panelHeight, 500px)', 'var(--panelHeight, 500px)']
  ])('height=%s sets --calendar-height to %s', async (height, expected) => {
    expect(await hostStyle(height)).toContain(`--calendar-height: ${expected};`);
  });

  test.each([
    '100px; } :host { outline: 9px solid red',
    '100px</style><img src=x onerror=alert(1)>',
    'expression(alert(1))',
    'url(javascript:alert(1))',
    ''
  ])('height=%s falls back to the default', async height => {
    const css = await hostStyle(height);
    expect(css).toContain('--calendar-height: 800px;');
    expect(css).not.toContain('9px solid red');
    expect(css).not.toContain('alert(1)');
    expect(el.shadowRoot.querySelector('img')).toBeNull();
  });

  test('sanitizeSize rejects non-string values and overlong input', () => {
    expect(StyleUtils.sanitizeSize(null)).toBe('800px');
    expect(StyleUtils.sanitizeSize({}, '10px')).toBe('10px');
    expect(StyleUtils.sanitizeSize(450)).toBe('450px');
    expect(StyleUtils.sanitizeSize(`calc(${'1px + '.repeat(40)}1px)`)).toBe('800px');
  });
});

describe('date and week-starts-on attributes', () => {
  let el;
  let warn;

  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    el.remove();
    warn.mockRestore();
  });

  test('an unparseable date opens on today instead of failing to render', async () => {
    el = document.createElement('forcecal-main');
    el.setAttribute('date', 'not-a-date');
    document.body.appendChild(el);
    await flush();

    const today = new Date();
    const shown = el.stateManager.getState().currentDate;
    expect(Number.isNaN(shown.getTime())).toBe(false);
    expect([shown.getFullYear(), shown.getMonth()]).toEqual([
      today.getFullYear(),
      today.getMonth()
    ]);
    expect(el.shadowRoot.querySelectorAll('.fc-month-day').length).toBeGreaterThanOrEqual(28);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('not-a-date'));
  });

  test.each([
    ['9', 0],
    ['-1', 0],
    ['monday', 0],
    ['1', 1],
    ['6', 6]
  ])('week-starts-on=%s resolves to %s', async (value, expected) => {
    el = document.createElement('forcecal-main');
    el.setAttribute('week-starts-on', value);
    el.setAttribute('date', '2026-07-15T12:00:00');
    document.body.appendChild(el);
    await flush();

    expect(el.stateManager.getState().config.weekStartsOn).toBe(expected);
    const firstHeader = el.shadowRoot.querySelector('.fc-month-header-cell');
    expect(firstHeader.textContent.trim().slice(0, 2)).toBe(
      ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'][expected]
    );
  });
});
