/**
 * ForceCalendar - Main calendar component
 *
 * The primary interface component that integrates all views and features
 */

import { BaseComponent } from '../core/BaseComponent.js';
import StateManager from '../core/StateManager.js';
import { StyleUtils, THEME_PRESETS } from '../utils/StyleUtils.js';
import { DateUtils } from '../utils/DateUtils.js';
import { DOMUtils } from '../utils/DOMUtils.js';

// Import view renderers (pure JS classes, Locker Service compatible)
import { MonthViewRenderer } from '../renderers/MonthViewRenderer.js';
import { WeekViewRenderer } from '../renderers/WeekViewRenderer.js';
import { DayViewRenderer } from '../renderers/DayViewRenderer.js';

// Import EventForm component (registers custom element as side effect)
import './EventForm.js';
import { EventDetails } from './EventDetails.js';

export class ForceCalendar extends BaseComponent {
  static RENDERERS = {
    month: MonthViewRenderer,
    week: WeekViewRenderer,
    day: DayViewRenderer
  };

  static get observedAttributes() {
    return [
      'view',
      'date',
      'locale',
      'timezone',
      'week-starts-on',
      'height',
      'theme',
      'readonly',
      'show-color-picker'
    ];
  }

  /** Update this presentational option without replacing an open editor. */
  attributeChangedCallback(name, oldValue, newValue) {
    if (name === 'show-color-picker') {
      this.setProp(name, newValue);
      const form = this.$('#event-modal');
      if (form) form.showColorPicker = this.showColorPicker;
      return;
    }
    super.attributeChangedCallback(name, oldValue, newValue);
  }

  /**
   * setEvents() calls made before the state manager exists, replayed in
   * order by initialize()
   * @private @type {Array<{ events: Array<object|import('../core/StateManager.js').CalendarEvent>, options: import('../core/StateManager.js').EventsSetOptions }>}
   */
  _pendingSnapshots = [];

  /**
   * Timer for the deferred first-mount `calendar-range-change`
   * @private @type {ReturnType<typeof setTimeout>|null}
   */
  _initialRangeTimer = null;

  constructor() {
    super();
    this.stateManager = null;
    this.currentView = null;
    this._hasRendered = false; // Track if initial render is complete
    this._busUnsubscribers = [];
  }

  /**
   * Whether a live StateManager is attached. False before the first
   * connection and after destroy(), when the public API queues or no-ops
   * instead of throwing.
   * @returns {boolean}
   * @private
   */
  _isInitialised() {
    return Boolean(this.stateManager && this.stateManager.state);
  }

  /**
   * Map a requested view onto one the component can render, warning about
   * (and ignoring) values without a renderer instead of showing an empty grid.
   * @param {string|null|undefined} view
   * @param {string} [fallback='month']
   * @returns {string}
   * @private
   */
  _resolveView(view, fallback = 'month') {
    if (!view) return fallback;
    if (Object.prototype.hasOwnProperty.call(ForceCalendar.RENDERERS, view)) return view;
    // eslint-disable-next-line no-console
    console.warn(`[ForceCalendar] Unknown view "${view}", falling back to "${fallback}"`);
    return fallback;
  }

  /**
   * Route observed-attribute changes into the StateManager.
   * Without this, attribute updates after mount (view, locale, timezone,
   * week-starts-on, date) only re-rendered from stale state and had no
   * visible effect. 'height' is presentational and picked up by render().
   */
  propChanged(name, oldValue, newValue) {
    if (!this._isInitialised() || oldValue === newValue) return;

    switch (name) {
      case 'readonly':
        // Close the editor before replacing its DOM and release its focus trap.
        if (this.readOnly) this._closeEventInteractions();
        this.stateManager.updateConfig({ readOnly: this.readOnly });
        break;
      case 'view':
        if (newValue) {
          this.stateManager.setView(this._resolveView(newValue, this.stateManager.getView()));
        }
        break;
      case 'date': {
        const date = newValue ? new Date(newValue) : null;
        if (date && !isNaN(date.getTime())) this.stateManager.setDate(date);
        break;
      }
      case 'locale':
        if (newValue) this.stateManager.updateConfig({ locale: newValue });
        break;
      case 'timezone':
        if (newValue) this.stateManager.updateConfig({ timeZone: newValue });
        break;
      case 'week-starts-on': {
        const day = parseInt(newValue, 10);
        if (!Number.isNaN(day)) this.stateManager.updateConfig({ weekStartsOn: day });
        break;
      }
    }
  }

  /**
   * Date to open on: the `date` attribute when it parses, otherwise today.
   * An unparseable value is ignored with a warning rather than left to
   * throw while the first view is built.
   * @private
   */
  _resolveInitialDate(value) {
    if (!value) {
      return new Date();
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      console.warn(`forcecal-main: ignoring invalid date "${value}"`);
      return new Date();
    }
    return date;
  }

  /**
   * First day of the week from the `week-starts-on` attribute (0 Sunday to
   * 6 Saturday), defaulting to Sunday for anything else.
   * @private
   */
  _resolveWeekStart(value) {
    const day = parseInt(value, 10);
    return day >= 0 && day <= 6 ? day : 0;
  }

  initialize() {
    // Frameworks may set the property before customElements.define().
    this._upgradeProperty('readOnly');
    this._upgradeProperty('showColorPicker');

    // Initialize state manager with config from attributes
    const config = {
      view: this._resolveView(this.getAttribute('view')),
      date: this._resolveInitialDate(this.getAttribute('date')),
      locale: this.getAttribute('locale') || 'en-US',
      timeZone: this.getAttribute('timezone') || Intl.DateTimeFormat().resolvedOptions().timeZone,
      weekStartsOn: this._resolveWeekStart(this.getAttribute('week-starts-on')),
      readOnly: this.readOnly
    };

    this.stateManager = new StateManager(config);

    // Subscribe to state changes (store unsubscribe for cleanup)
    this._stateUnsubscribe = this.stateManager.subscribe(this.handleStateChange.bind(this));

    // Forward bus events to DOM events. These live as long as the state
    // manager (until destroy()), so API calls made while the element is
    // detached still dispatch their events to listeners on the element.
    this.setupEventListeners();

    // Frameworks may assign `events` before the element is upgraded (for
    // example when the component is imported lazily); re-run the setter so
    // the snapshot reaches the state manager instead of shadowing the accessor.
    this._upgradeProperty('events');
    const pending = this._pendingSnapshots;
    this._pendingSnapshots = [];
    pending.forEach(({ events, options }) => this.stateManager.setEvents(events, options));
  }

  /**
   * Re-apply a property that was set as an own data property before the
   * custom element was upgraded, so the class accessor sees the value.
   * @param {string} name
   * @private
   */
  _upgradeProperty(name) {
    if (Object.prototype.hasOwnProperty.call(this, name)) {
      const value = this[name];
      delete this[name];
      this[name] = value;
    }
  }

  setupEventListeners() {
    // Clean up any existing subscriptions before re-subscribing
    this._busUnsubscribers.forEach(unsub => unsub());
    this._busUnsubscribers = [];

    const bus = this.stateManager.eventBus;

    // Navigation events
    this._busUnsubscribers.push(
      bus.on('navigation:*', (data, event) => {
        this.emit('calendar-navigate', { action: event.split(':')[1], ...data });
      })
    );

    // View change events
    this._busUnsubscribers.push(
      bus.on('view:changed', data => {
        this.emit('calendar-view-change', data);
      })
    );

    const forwardEventAction = (action, data) => {
      this.emit(`calendar-event-${action}`, data);
    };

    // Event management events (canonical + backward-compatible aliases)
    this._busUnsubscribers.push(
      bus.on('event:add', data => {
        forwardEventAction('add', data);
      })
    );
    this._busUnsubscribers.push(
      bus.on('event:update', data => {
        forwardEventAction('update', data);
      })
    );
    this._busUnsubscribers.push(
      bus.on('event:remove', data => {
        forwardEventAction('remove', data);
      })
    );
    // Specific lifecycle events — do NOT call forwardEventAction here; the
    // canonical event:add/update/remove handlers above already forward the
    // generic CustomEvent.  These handlers emit only the specific variant so
    // consumers that care about the distinction can subscribe to it without
    // receiving the generic event a second time.
    this._busUnsubscribers.push(
      bus.on('event:added', data => {
        this.emit('calendar-event-added', data);
      })
    );
    this._busUnsubscribers.push(
      bus.on('event:updated', data => {
        this.emit('calendar-event-updated', data);
      })
    );
    this._busUnsubscribers.push(
      bus.on('event:deleted', data => {
        this.emit('calendar-event-deleted', data);
      })
    );

    // Snapshot loads (setEvents / events property) — one event per snapshot
    this._busUnsubscribers.push(
      bus.on('events:set', data => {
        this.emit('calendar-events-set', data);
      })
    );

    // Visible window changes (view, date or week start), emitted after the
    // navigation / view-change events that caused them
    this._busUnsubscribers.push(
      bus.on('range:changed', data => {
        this.emit('calendar-range-change', data);
      })
    );

    // Date selection events
    this._busUnsubscribers.push(
      bus.on('date:selected', data => {
        this.emit('calendar-date-select', data);
      })
    );
  }

  handleStateChange(newState, oldState) {
    // If not yet rendered, do nothing (mount will handle initial render)
    if (!this._hasRendered) {
      return;
    }

    // Check what changed
    const viewChanged = newState.view !== oldState?.view;
    const dateChanged = newState.currentDate?.getTime() !== oldState?.currentDate?.getTime();
    const eventsChanged = newState.events !== oldState?.events;
    const loadingChanged = newState.loading !== oldState?.loading;
    const errorChanged = newState.error !== oldState?.error;

    // For loading/error state changes, do full re-render (rare)
    if (errorChanged) {
      this.render();
      return;
    }
    if (loadingChanged) {
      this._updateLoadingState(newState.loading);
      return;
    }

    // Update local view reference if needed
    if (viewChanged) {
      this.currentView = newState.view;
    }

    // Targeted updates based on what changed
    if (viewChanged) {
      // View changed: update title, buttons, and switch view
      this._updateTitle();
      this._updateViewButtons();
      this._switchView();
    } else if (dateChanged) {
      // Date changed: update title and re-render view
      this._updateTitle();
      this._updateViewContent();
    } else if (eventsChanged) {
      // Events changed: only re-render view content
      this._updateViewContent();
    }
    if (viewChanged || dateChanged) this._closeEventInteractions();
    else if (eventsChanged && !this._savingEvent) this._syncEventInteraction();
    // Selection changes are handled by the view internally, no action needed here
  }

  /**
   * Update only the title text (no DOM recreation)
   */
  _updateTitle() {
    const titleEl = this.$('.fc-title');
    if (titleEl) {
      const state = this.stateManager.getState();
      titleEl.textContent = this.getTitle(state.currentDate, state.view);
    }
  }

  /**
   * Update view button active states (no DOM recreation)
   */
  _updateViewButtons() {
    const state = this.stateManager.getState();
    this.$$('[data-view]').forEach(button => {
      const isActive = button.dataset.view === state.view;
      button.classList.toggle('active', isActive);
    });
  }

  /**
   * Switch to a different view type
   */
  _switchView() {
    const container = this.$('#calendar-view-container');
    if (!container) return;

    // Clean up previous view
    if (this._currentViewInstance) {
      if (this._currentViewInstance.cleanup) {
        this._currentViewInstance.cleanup();
      }
    }

    // Create new view using renderer classes
    try {
      const RendererClass = ForceCalendar.RENDERERS[this.currentView] || MonthViewRenderer;
      const viewRenderer = new RendererClass(container, this.stateManager);
      viewRenderer._viewType = this.currentView;
      this._currentViewInstance = viewRenderer;
      viewRenderer.render();
      // Note: No subscription - handleStateChange manages all view updates
    } catch (err) {
      console.error('[ForceCalendar] Error switching view:', err);
    }
  }

  /**
   * Re-render only the view content (not header)
   */
  _updateViewContent() {
    if (this._currentViewInstance && this._currentViewInstance.render) {
      this._currentViewInstance.render();
    }
  }

  /**
   * Toggle loading overlay without rebuilding the component tree.
   */
  _updateLoadingState(isLoading) {
    const loadingEl = this.$('.fc-loading');
    const viewContainer = this.$('.fc-view-container');
    if (loadingEl) {
      loadingEl.style.display = isLoading ? 'flex' : 'none';
    }
    if (viewContainer) {
      viewContainer.style.display = isLoading ? 'none' : 'flex';
    }
  }

  mount() {
    // Re-entrant: connectedCallback runs again whenever the element is moved
    // or re-attached (React reconciliation/portals, LWC re-render, StrictMode
    // double-mount). The StateManager survives unmount(), so only the bindings
    // released there are restored here; after an explicit destroy() start over.
    if (!this._isInitialised()) {
      this.initialize();
    }
    if (!this._stateUnsubscribe) {
      this._stateUnsubscribe = this.stateManager.subscribe(this.handleStateChange.bind(this));
    }
    this.currentView = this.stateManager.getView();
    super.mount();
  }

  render() {
    // Nothing to draw without a state manager (after destroy() while the
    // element is still attached); the next attach initialises and renders
    if (!this._isInitialised()) return;
    this._closeEventInteractions(false);
    this._eventDetails?.destroy();
    this._eventDetails = null;
    super.render();
  }

  _eventFingerprint(event) {
    return JSON.stringify([
      event.title,
      +new Date(event.start),
      +new Date(event.end),
      event.location,
      event.allDay,
      event.backgroundColor,
      EventDetails.isRecurring(event)
    ]);
  }

  _editableInteraction() {
    if (this.readOnly || !this._isInitialised() || !this._eventInteraction) return null;
    const context = this._eventInteraction;
    const event = this.stateManager.findEvent(context.masterId);
    return event &&
      !context.stale &&
      !EventDetails.isRecurring(event) &&
      this._eventFingerprint(event) === context.fingerprint
      ? event
      : null;
  }

  _syncEventInteraction() {
    const context = this._eventInteraction;
    if (!context) return;
    const current = this.stateManager.findEvent(context.masterId);
    if (current && this._eventFingerprint(current) === context.fingerprint) {
      const anchor = [...this.$$('.fc-event')].find(el => el.dataset.eventId === context.eventId);
      if (anchor) {
        context.anchor = anchor;
        if (this._eventDetails) this._eventDetails.anchor = anchor;
      }
      return;
    }
    context.stale = true;
    const modal = this.$('#event-modal');
    if (modal?.hasAttribute('open') && modal.editingEventId !== null) {
      modal.showError(
        'This event changed or was removed. Close this form and reopen the event before editing.'
      );
    } else {
      this._eventDetails?.close();
    }
  }

  _deleteInteraction() {
    const event = this._editableInteraction();
    if (!event) {
      this._closeEventInteractions();
      return;
    }
    this._savingEvent = true;
    try {
      if (this.stateManager.deleteEvent(event.id)) this._eventDetails?.close();
      else this._eventDetails?.showError('The event could not be deleted. Please try again.');
    } catch (_) {
      this._eventDetails?.showError('The event could not be deleted. Please try again.');
    } finally {
      this._savingEvent = false;
    }
  }

  _restoreEventFocus() {
    const context = this._eventInteraction;
    if (!context) return;
    this._eventInteraction = null;
    if (!this.isConnected) return;
    // Compare data values rather than interpolating host-provided ids into CSS.
    const chip = [...this.$$('.fc-event')].find(el => el.dataset.eventId === context.eventId);
    const target =
      chip ||
      (context.anchor?.isConnected ? context.anchor : null) ||
      this.$('[data-action="today"]');
    if (DOMUtils.canRestoreFocus(target)) target.focus();
  }

  _closeEventInteractions(restoreFocus = true) {
    this._eventDetails?.close(false);
    this.$('#event-modal')?.close(false);
    if (restoreFocus) this._restoreEventFocus();
    else this._eventInteraction = null;
  }

  loadView(viewType) {
    if (!viewType || this.currentView === viewType) return;
    this.currentView = viewType;
    this._switchView();
    this._updateViewButtons();
    this._updateTitle();
  }

  getStyles() {
    const height = StyleUtils.sanitizeSize(this.getAttribute('height'));

    return `
            ${StyleUtils.getBaseStyles()}
            ${StyleUtils.getButtonStyles()}
            ${StyleUtils.getGridStyles()}
            ${StyleUtils.getAnimations()}
            ${EventDetails.getStyles()}

            :host {
                --calendar-height: ${height};
                display: block;
                font-family: var(--fc-font-family);
            }

            .force-calendar {
                display: flex;
                flex-direction: column;
                height: var(--calendar-height);
                background: var(--fc-background);
                border: 1px solid var(--fc-border-color);
                border-radius: var(--fc-border-radius-lg);
                overflow: hidden;
                box-shadow: var(--fc-shadow);
            }

            .fc-header {
                display: grid;
                grid-template-columns: 1fr auto 1fr;
                align-items: center;
                padding: var(--fc-spacing-md) var(--fc-spacing-lg);
                background: rgba(255, 255, 255, 0.95);
                -webkit-backdrop-filter: blur(8px); /* Safari support */
                backdrop-filter: blur(8px);
                border-bottom: 1px solid var(--fc-border-color);
                z-index: 10;
                position: sticky;
                top: 0;
            }

            .fc-header-left {
                display: flex;
                align-items: center;
                gap: var(--fc-spacing-md);
                justify-self: start;
                flex-basis: 0; /* Force Safari to distribute space */
            }

            .fc-header-center {
                display: flex;
                align-items: center;
                gap: var(--fc-spacing-lg);
                justify-self: center;
            }

            .fc-header-right {
                display: flex;
                align-items: center;
                gap: var(--fc-spacing-md);
                justify-self: end;
                flex-basis: 0; /* Force Safari to distribute space */
            }

            .fc-title {
                font-size: 14px;
                font-weight: var(--fc-font-weight-semibold);
                color: var(--fc-text-color);
                white-space: nowrap;
                letter-spacing: -0.01em;
                min-width: 140px;
                text-align: center;
            }

            .fc-btn-today {
                border-radius: var(--fc-border-radius-sm);
                padding: 0 12px;
                font-size: 12px;
                font-weight: var(--fc-font-weight-medium);
                border: 1px solid var(--fc-border-color);
                background: var(--fc-background);
                color: var(--fc-text-color);
                height: 28px;
                transition: all var(--fc-transition-fast);
                cursor: pointer;
                display: flex;
                align-items: center;
            }

            .fc-btn-today:hover {
                background: var(--fc-background-hover);
                border-color: var(--fc-border-color-hover);
            }

            .fc-nav-arrow {
                border: 1px solid var(--fc-border-color);
                background: var(--fc-background);
                height: 28px;
                width: 28px;
                display: flex;
                align-items: center;
                justify-content: center;
                border-radius: var(--fc-border-radius-sm);
                color: var(--fc-text-secondary);
                cursor: pointer;
                transition: all var(--fc-transition-fast);
                padding: 0;
            }

            .fc-month-day:focus-visible,
            .fc-hour-slot:focus-visible,
            .fc-event:focus-visible {
                outline: 2px solid var(--fc-primary-color);
                outline-offset: -2px;
            }

            .fc-event { touch-action: ${this.readOnly ? 'auto' : 'none'}; }

            .fc-dragging {
                opacity: 0.6;
                z-index: 30;
                pointer-events: none;
            }

            .fc-drop-target {
                outline: 2px dashed var(--fc-primary-color);
                outline-offset: -2px;
            }

            .fc-resize-handle {
                position: absolute;
                left: 0;
                right: 0;
                bottom: 0;
                height: 6px;
                cursor: ns-resize;
            }

            .fc-drag-selection {
                position: absolute;
                left: 2px;
                right: 2px;
                background: color-mix(in srgb, var(--fc-primary-color) 18%, transparent);
                border: 1px solid var(--fc-primary-color);
                border-radius: 4px;
                pointer-events: none;
                z-index: 20;
            }

            .fc-nav-arrow:focus-visible,
            .fc-btn:focus-visible,
            .fc-btn-today:focus-visible,
            .fc-view-button:focus-visible {
                outline: 2px solid var(--fc-primary-color);
                outline-offset: 2px;
            }

            .fc-nav-arrow:hover {
                background: var(--fc-background-hover);
                color: var(--fc-text-color);
                border-color: var(--fc-border-color-hover);
            }

            /* View Switcher - Fused Button Group */
            .fc-view-buttons {
                display: flex;
                border: 1px solid var(--fc-border-color);
                border-radius: var(--fc-border-radius-sm);
                overflow: hidden;
            }

            .fc-view-button {
                background: var(--fc-background);
                border: none;
                border-right: 1px solid var(--fc-border-color);
                color: var(--fc-text-secondary);
                padding: 0 12px;
                font-size: var(--fc-font-size-sm);
                font-weight: var(--fc-font-weight-medium);
                transition: background-color var(--fc-transition-fast);
                cursor: pointer;
                height: 28px;
                display: flex;
                align-items: center;
            }
            
            .fc-view-button:last-child {
                border-right: none;
            }

            .fc-view-button:hover:not(.active) {
                background: var(--fc-background-hover);
                color: var(--fc-text-color);
            }

            .fc-view-button.active {
                background: var(--fc-background-alt);
                color: var(--fc-text-color);
                font-weight: var(--fc-font-weight-semibold);
                box-shadow: inset 0 2px 4px rgba(0,0,0,0.02);
            }

            .fc-body {
                flex: 1;
                position: relative;
                background: var(--fc-background);
                min-height: 0;
                display: flex;
                flex-direction: column;
            }

            .fc-view-container {
                flex: 1;
                position: relative;
                min-height: 0;
                display: flex;
                flex-direction: column;
            }

            /* Ensure view container has proper dimensions */
            #calendar-view-container {
                display: block;
                width: 100%;
                height: 100%;
                flex: 1;
            }

            #calendar-view-container > * {
                display: block;
                width: 100%;
                height: 100%;
            }

            /* Loading state */
            .fc-loading {
                position: absolute;
                top: 50%;
                left: 50%;
                transform: translate(-50%, -50%);
                display: flex;
                flex-direction: column;
                align-items: center;
                gap: var(--fc-spacing-md);
                color: var(--fc-text-secondary);
            }

            .fc-spinner {
                width: 24px;
                height: 24px;
                border: 3px solid var(--fc-border-color);
                border-top-color: var(--fc-primary-color);
                border-radius: 50%;
                animation: fc-spin 1s linear infinite;
            }

            /* Error state */
            .fc-error {
                padding: var(--fc-spacing-xl);
                text-align: center;
                color: var(--fc-danger-color);
                background: #FEF2F2;
                border-radius: var(--fc-border-radius);
                margin: var(--fc-spacing-xl);
            }

            /* Icons */
            .fc-icon {
                width: 18px;
                height: 18px;
                fill: currentColor;
            }

            /* Responsive Adjustments */
            @media (max-width: 850px) {
                .fc-header {
                    display: flex;
                    flex-direction: column;
                    align-items: stretch;
                    gap: var(--fc-spacing-md);
                    height: auto;
                    position: static;
                    padding: var(--fc-spacing-md);
                }

                .fc-header-center {
                    order: -1;
                    text-align: center;
                    width: 100%;
                    padding: var(--fc-spacing-xs) 0;
                }

                .fc-header-left,
                .fc-header-right {
                    justify-content: space-between;
                    width: 100%;
                }

                #create-event-btn {
                    flex: 1;
                }
            }

            /* Month View Styles (inline rendering for Locker Service compatibility) */
            .fc-month-view {
                display: flex;
                flex-direction: column;
                height: 100%;
                background: var(--fc-background);
            }

            .fc-month-header {
                display: grid;
                grid-template-columns: repeat(7, 1fr);
                border-bottom: 1px solid var(--fc-border-color);
                background: var(--fc-background-alt);
            }

            .fc-month-header-cell {
                padding: 12px 8px;
                text-align: center;
                font-size: 11px;
                font-weight: 600;
                color: var(--fc-text-light);
                text-transform: uppercase;
                letter-spacing: 0.05em;
            }

            .fc-month-body {
                display: flex;
                flex-direction: column;
                flex: 1;
            }

            .fc-month-week {
                display: grid;
                grid-template-columns: repeat(7, 1fr);
                flex: 1;
                min-height: 100px;
            }

            .fc-month-day {
                background: var(--fc-background);
                border-right: 1px solid var(--fc-border-color);
                border-bottom: 1px solid var(--fc-border-color);
                padding: 4px;
                min-height: 80px;
                cursor: pointer;
                transition: background-color 0.15s ease;
                display: flex;
                flex-direction: column;
            }

            .fc-month-day:hover {
                background: var(--fc-background-hover);
            }

            .fc-month-day:last-child {
                border-right: none;
            }

            .fc-month-day.other-month {
                background: var(--fc-background-alt);
            }

            .fc-month-day.other-month .fc-day-number {
                color: var(--fc-text-light);
            }

            .fc-month-day.today {
                background: rgba(37, 99, 235, 0.05);
            }

            .fc-month-day.today .fc-day-number {
                background: var(--fc-primary-color);
                color: white;
                border-radius: 50%;
                width: 24px;
                height: 24px;
                display: flex;
                align-items: center;
                justify-content: center;
            }

            .fc-day-number {
                font-size: 13px;
                font-weight: 500;
                color: var(--fc-text-color);
                padding: 2px 4px;
                margin-bottom: 4px;
            }

            .fc-day-events {
                display: flex;
                flex-direction: column;
                gap: 2px;
                flex: 1;
                overflow: hidden;
            }

            .fc-event {
                font-size: 11px;
                padding: 2px 6px;
                border-radius: 3px;
                color: white;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
                cursor: pointer;
                transition: transform 0.1s ease;
            }

            .fc-event:hover {
                transform: scale(1.02);
            }

            .fc-more-events {
                font-size: 10px;
                color: var(--fc-text-light);
                padding: 2px 4px;
                font-weight: 500;
            }

            /* Week View Styles (inline rendering for Locker Service compatibility) */
            .fc-week-view {
                display: flex;
                flex-direction: column;
                height: 100%;
                background: var(--fc-background);
            }

            /* Day View Styles (inline rendering for Locker Service compatibility) */
            .fc-day-view {
                display: flex;
                flex-direction: column;
                height: 100%;
                background: var(--fc-background);
            }
        `;
  }

  template() {
    const state = this.stateManager.getState();
    const { currentDate, view, loading, error } = state;

    if (error) {
      return `
                <div class="force-calendar">
                    <div class="fc-error">
                        <p><strong>Error:</strong> ${DOMUtils.escapeHTML(error.message || 'An error occurred')}</p>
                    </div>
                </div>
            `;
    }

    const title = this.getTitle(currentDate, view);

    return `
            <div class="force-calendar">
                <header class="fc-header">
                    <div class="fc-header-left">
                        <button class="fc-btn-today" data-action="today">
                            Today
                        </button>
                    </div>

                    <div class="fc-header-center">
                        <button class="fc-nav-arrow" data-action="previous" title="Previous" aria-label="Previous ${view}">
                            ${this.getIcon('chevron-left')}
                        </button>
                        <h2 class="fc-title" aria-live="polite">${DOMUtils.escapeHTML(title)}</h2>
                        <button class="fc-nav-arrow" data-action="next" title="Next" aria-label="Next ${view}">
                            ${this.getIcon('chevron-right')}
                        </button>
                    </div>

                    <div class="fc-header-right">
                        <button class="fc-btn fc-btn-primary" id="create-event-btn" ${this.readOnly ? 'disabled' : ''} style="height: 28px; padding: 0 12px; font-size: 12px;">
                            + New Event
                        </button>
                        <div class="fc-view-buttons" role="group" aria-label="Calendar view">
                            <button class="fc-view-button ${view === 'month' ? 'active' : ''}"
                                    aria-pressed="${view === 'month' ? 'true' : 'false'}"
                                    data-view="month">Month</button>
                            <button class="fc-view-button ${view === 'week' ? 'active' : ''}"
                                    aria-pressed="${view === 'week' ? 'true' : 'false'}"
                                    data-view="week">Week</button>
                            <button class="fc-view-button ${view === 'day' ? 'active' : ''}"
                                    aria-pressed="${view === 'day' ? 'true' : 'false'}"
                                    data-view="day">Day</button>
                        </div>
                    </div>
                </header>

                <div class="fc-body">
                    <div class="fc-loading" style="display: ${loading ? 'flex' : 'none'};">
                        <div class="fc-spinner"></div>
                        <span>Loading...</span>
                    </div>
                    <div class="fc-view-container" style="display: ${loading ? 'none' : 'flex'};">
                        ${this.renderView()}
                    </div>
                </div>
                
                <div id="event-details" class="fc-details-overlay" hidden></div>
                <forcecal-event-form id="event-modal" show-color-picker="${this.showColorPicker}"></forcecal-event-form>
            </div>
        `;
  }

  renderView() {
    // Use a plain div container - we'll manually instantiate view classes
    // This bypasses Locker Service's custom element restrictions
    return '<div id="calendar-view-container"></div>';
  }

  /**
   * Apply a named theme preset (e.g. theme="slds") as host-level custom
   * properties so it cascades into the shadow DOM and stays overridable
   * by page-level --fc-* variables.
   */
  _applyTheme(name) {
    const preset = THEME_PRESETS[name];
    for (const token of Object.keys(THEME_PRESETS.slds)) {
      if (preset && preset[token]) {
        this.style.setProperty(token, preset[token]);
      } else {
        this.style.removeProperty(token);
      }
    }
  }

  afterRender() {
    this._applyTheme(this.getAttribute('theme'));

    // Manually instantiate and mount view renderer (bypasses Locker Service)
    const container = this.$('#calendar-view-container');

    // Only create view once per view type change
    if (container && this.stateManager && this.currentView) {
      // Check if container actually has content (render() clears shadow DOM)
      if (
        this._currentViewInstance &&
        this._currentViewInstance._viewType === this.currentView &&
        container.children.length > 0
      ) {
        return;
      }

      // Clean up previous view if exists
      if (this._currentViewInstance) {
        if (this._currentViewInstance.cleanup) {
          this._currentViewInstance.cleanup();
        }
        if (this._viewUnsubscribe) {
          this._viewUnsubscribe();
          this._viewUnsubscribe = null;
        }
      }

      // Create view renderer using the appropriate renderer class
      try {
        const RendererClass = ForceCalendar.RENDERERS[this.currentView] || MonthViewRenderer;
        const viewRenderer = new RendererClass(container, this.stateManager);
        viewRenderer._viewType = this.currentView;
        this._currentViewInstance = viewRenderer;
        viewRenderer.render();
        // Note: No subscription here - handleStateChange manages all view updates
        // via _updateViewContent(), _switchView(), or full re-render
      } catch (err) {
        console.error('[ForceCalendar] Error creating/rendering view:', err);
      }
    }

    // Add event listeners for buttons using tracked addListener
    this.$$('[data-action]').forEach(button => {
      this.addListener(button, 'click', this.handleNavigation);
    });

    this.$$('[data-view]').forEach(button => {
      this.addListener(button, 'click', this.handleViewChange);
    });

    // Event Modal Handling
    const modal = this.$('#event-modal');
    const createBtn = this.$('#create-event-btn');

    if (createBtn && modal) {
      this.addListener(createBtn, 'click', () => {
        if (!this.readOnly) {
          this._closeEventInteractions(false);
          modal.open(new Date());
        }
      });
    }

    // Listen for day clicks from the view
    this.addListener(this.shadowRoot, 'day-click', e => {
      if (modal && !this.readOnly) {
        this._closeEventInteractions(false);
        modal.open(e.detail.date);
      }
    });

    // Drag-to-create emits a range: surface it and open the form prefilled
    this.addListener(this.shadowRoot, 'range-select', e => {
      if (this.readOnly) return;
      this.emit('calendar-range-select', e.detail);
      // A host listener may have toggled readOnly or replaced the view.
      if (modal?.isConnected && !this.readOnly) {
        this._closeEventInteractions(false);
        modal.open(e.detail.start, e.detail.end);
      }
    });

    const detailsContainer = this.$('#event-details');
    if (detailsContainer) {
      this._eventDetails = new EventDetails(detailsContainer, {
        onEdit: () => {
          const event = this._editableInteraction();
          if (!event || !modal) return;
          this._eventDetails.close(false);
          modal.edit(event);
        },
        onDelete: () => this._deleteInteraction(),
        onClose: restoreFocus => {
          if (restoreFocus) this._restoreEventFocus();
        }
      });
    }
    this.addListener(this.shadowRoot, 'event-activate', e => {
      const { eventId, anchor } = e.detail;
      const instance = this.stateManager.resolveEventInstance(eventId);
      if (!instance || !anchor?.isConnected || !this._eventDetails) return;
      this._closeEventInteractions(false);
      this._eventInteraction = {
        eventId,
        anchor,
        masterId: instance.event.id,
        fingerprint: this._eventFingerprint(instance.event)
      };
      this._eventDetails.open(
        instance,
        anchor,
        this.readOnly,
        this.stateManager.getState().config.locale
      );
    });

    if (modal) {
      this.addListener(modal, 'close', e => {
        if (e.detail.restoreFocus) this._restoreEventFocus();
      });
      this.addListener(modal, 'save', e => {
        if (this.readOnly || !this._isInitialised() || !modal.isConnected) {
          e.preventDefault();
          return;
        }
        const editing = modal.editingEventId !== null;
        const existing = editing ? this._editableInteraction() : null;
        if (editing && (!existing || existing.id !== modal.editingEventId)) {
          e.preventDefault();
          modal.showError(
            'This event changed or was removed. Close this form and reopen the event before editing.'
          );
          return;
        }
        this._savingEvent = true;
        try {
          // Only pass editable fields. Core retains description, metadata,
          // external ids and other host-owned event properties on update.
          const { title, start, end, location, allDay, backgroundColor } = e.detail;
          const patch = { title, start, end, location, allDay, backgroundColor };
          const result = editing
            ? this.stateManager.updateEvent(existing.id, {
                ...patch,
                endTimeZone: existing.endTimeZone
              })
            : this.stateManager.addEvent({
                id:
                  window.crypto && typeof window.crypto.randomUUID === 'function'
                    ? window.crypto.randomUUID()
                    : Math.random().toString(36).substring(2, 15),
                ...patch
              });
          if (!result) throw new Error('Event could not be saved');
        } catch (_) {
          e.preventDefault();
          modal.showError('The event could not be saved. Check its details and try again.');
        } finally {
          this._savingEvent = false;
        }
      });
    }

    // Mark initial render as complete for targeted updates
    const firstRender = !this._hasRendered;
    this._hasRendered = true;

    // Announce the initial visible window once the first mount is complete so
    // consumers can load data for it without waiting for a navigation. It is
    // deferred to a macrotask so listeners attached right after appendChild
    // (framework refs and effects, lazy define()) still receive it; if the
    // element is detached before it fires, the announcement is dropped.
    if (firstRender && this._isInitialised()) {
      this._cancelInitialRangeAnnouncement();
      this._initialRangeTimer = setTimeout(() => {
        this._initialRangeTimer = null;
        if (!this._isInitialised()) return;
        const state = this.stateManager.getState();
        this.emit('calendar-range-change', {
          ...this.stateManager.getVisibleRange(),
          view: state.view,
          date: state.currentDate
        });
      }, 0);
    }
  }

  /** @private */
  _cancelInitialRangeAnnouncement() {
    if (this._initialRangeTimer !== null) {
      clearTimeout(this._initialRangeTimer);
      this._initialRangeTimer = null;
    }
  }

  handleNavigation(event) {
    const action = event.currentTarget.dataset.action;
    switch (action) {
      case 'today':
        this.stateManager.today();
        break;
      case 'previous':
        this.stateManager.previous();
        break;
      case 'next':
        this.stateManager.next();
        break;
    }
  }

  handleViewChange(event) {
    const view = event.currentTarget.dataset.view;
    this.stateManager.setView(view);
  }

  getTitle(date, view) {
    const { locale, weekStartsOn } = this.stateManager.getState().config;

    switch (view) {
      case 'month':
        return DateUtils.formatDate(date, 'month', locale);
      case 'week': {
        const weekStart = DateUtils.startOfWeek(date, weekStartsOn);
        const weekEnd = DateUtils.endOfWeek(date, weekStartsOn);
        return DateUtils.formatDateRange(weekStart, weekEnd, locale);
      }
      case 'day':
        return DateUtils.formatDate(date, 'long', locale);
      default:
        return DateUtils.formatDate(date, 'month', locale);
    }
  }

  getIcon(name) {
    const icons = {
      'chevron-left': `
                <svg class="fc-icon" viewBox="0 0 24 24">
                    <path d="M15.41 7.41L14 6l-6 6 6 6 1.41-1.41L10.83 12z"/>
                </svg>
            `,
      'chevron-right': `
                <svg class="fc-icon" viewBox="0 0 24 24">
                    <path d="M10 6L8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z"/>
                </svg>
            `,
      calendar: `
                <svg class="fc-icon" viewBox="0 0 24 24">
                    <path d="M19 3h-1V1h-2v2H8V1H6v2H5c-1.11 0-1.99.9-1.99 2L3 19c0 1.1.89 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 16H5V8h14v11zM7 10h5v5H7z"/>
                </svg>
            `
    };

    return icons[name] || '';
  }

  // Public API methods

  /**
   * Disable user-driven event changes, leaving navigation, selection and host
   * data APIs available. Reflects the boolean HTML attribute `readonly`: any
   * present value is true. This is a UI option, not an authorization boundary.
   * @returns {boolean}
   */
  /** Whether the built-in event editor offers color selection. Defaults to true. */
  get showColorPicker() {
    return this.getAttribute('show-color-picker')?.trim().toLowerCase() !== 'false';
  }

  /** @param {boolean} value */
  set showColorPicker(value) {
    this.setAttribute('show-color-picker', String(Boolean(value)));
  }

  get readOnly() {
    return this.hasAttribute('readonly');
  }

  /** @param {boolean} value */
  set readOnly(value) {
    this.toggleAttribute('readonly', Boolean(value));
  }

  addEvent(event) {
    return this._isInitialised() ? this.stateManager.addEvent(event) : null;
  }

  updateEvent(eventId, updates) {
    return this._isInitialised() ? this.stateManager.updateEvent(eventId, updates) : null;
  }

  deleteEvent(eventId) {
    return this._isInitialised() ? this.stateManager.deleteEvent(eventId) : false;
  }

  getEvents() {
    return this.events;
  }

  /**
   * Replace the calendar's events with a complete snapshot, applying only the
   * differences: unchanged events keep their instance, changed ones are
   * replaced, new ones are added and events missing from the snapshot are
   * removed unless `removeMissing` is false. The view re-renders at most once
   * and a single `calendar-events-set` event describes the change set; no
   * per-event `calendar-event-add`/`-remove` events are dispatched.
   *
   * Occurrences of a recurring series (as found in view data and click
   * events) are mapped back to their master, so displayed events can be echoed
   * through a snapshot without collapsing the series.
   *
   * Before the element is connected (or after destroy()) the call is queued
   * and replayed in order on initialisation, in which case `null` is returned.
   *
   * @param {Iterable<object|import('../core/StateManager.js').CalendarEvent>|null|undefined} events - Complete snapshot of events (`null`/`undefined` clears)
   * @param {import('../core/StateManager.js').EventsSetOptions} [options={}]
   * @returns {import('../core/StateManager.js').EventsSetResult|null}
   * @throws {TypeError} If `events` is not iterable or an entry is not an object
   */
  setEvents(events, options = {}) {
    if (!this._isInitialised()) {
      this._pendingSnapshots.push({ events: StateManager.toSnapshot(events), options });
      return null;
    }
    return this.stateManager.setEvents(events, options);
  }

  /**
   * Declarative form of {@link ForceCalendar#setEvents}: assign a complete
   * snapshot and the calendar reconciles it with `removeMissing: true`.
   * Reading it returns the events currently held by the calendar, or the
   * snapshot that will be applied on initialisation while queued.
   *
   * @returns {import('../core/StateManager.js').CalendarEvent[]}
   */
  get events() {
    if (this._isInitialised()) return this.stateManager.getEvents();
    // Fold the queued calls the way setEvents() will apply them
    let pending = new Map();
    this._pendingSnapshots.forEach(({ events, options }) => {
      if (!options || options.removeMissing !== false) pending = new Map();
      events.forEach(entry => pending.set(entry.id, entry));
    });
    return /** @type {import('../core/StateManager.js').CalendarEvent[]} */ (
      Array.from(pending.values())
    );
  }

  /**
   * @param {Iterable<object|import('../core/StateManager.js').CalendarEvent>|null} events - Complete snapshot of events
   */
  set events(events) {
    this.setEvents(events);
  }

  /**
   * Get the window of dates the current view covers (leading and trailing
   * other-month days included). `end` is inclusive. The window is expressed in
   * the browser's local time zone regardless of the `timezone` attribute.
   *
   * @returns {import('../core/StateManager.js').VisibleRange|null} The range, or null before the element is initialised
   */
  getVisibleRange() {
    return this._isInitialised() ? this.stateManager.getVisibleRange() : null;
  }

  setView(view) {
    if (!this._isInitialised()) return;
    this.stateManager.setView(this._resolveView(view, this.stateManager.getView()));
  }

  setDate(date) {
    if (!this._isInitialised()) return;
    this.stateManager.setDate(date);
  }

  next() {
    if (!this._isInitialised()) return;
    this.stateManager.next();
  }

  previous() {
    if (!this._isInitialised()) return;
    this.stateManager.previous();
  }

  today() {
    if (!this._isInitialised()) return;
    this.stateManager.today();
  }

  unmount() {
    // Called by disconnectedCallback. Release everything bound to the rendered
    // tree (state subscription, view renderer and its timers, DOM listeners)
    // but keep the StateManager and its bus forwarding so the element keeps
    // its view, date and events, and keeps dispatching API events, while
    // detached. Full teardown is opt-in via destroy().
    this._releaseBindings();
  }

  destroy() {
    this._releaseBindings();
    this._busUnsubscribers.forEach(unsub => unsub());
    this._busUnsubscribers = [];

    if (this.stateManager) {
      this.stateManager.destroy();
    }
  }

  _releaseBindings() {
    this._closeEventInteractions(false);
    this._eventDetails?.destroy();
    this._eventDetails = null;
    this._cancelInitialRangeAnnouncement();

    if (this._stateUnsubscribe) {
      this._stateUnsubscribe();
      this._stateUnsubscribe = null;
    }

    if (this._currentViewInstance && this._currentViewInstance.cleanup) {
      this._currentViewInstance.cleanup();
    }
    this._currentViewInstance = null;
    this._hasRendered = false;
    super.cleanup();
  }
}

// Register component
if (!customElements.get('forcecal-main')) {
  customElements.define('forcecal-main', ForceCalendar);
}
