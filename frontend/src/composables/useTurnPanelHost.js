import { computed } from 'vue'
import { useUIStore } from '@/stores/ui'
import { providePortfolioActions } from './usePortfolioActions'
import { providePortfolioEsc } from './usePortfolioEsc'
import { usePortfolioPanelMode } from './usePortfolioPanelMode'
import { usePortfolioPanelWidth } from './usePortfolioPanelWidth'

// Issue #2629 (At a Glance AG1): the host seam of the turn panel. A page that is not the Portfolio calls this once in its setup,
// renders `<TurnPanelLayer />` inside its root element and puts `hostRootAttrs` on that root. It needs no timeline, scope, filters or
// selection. The host owns: the Esc registry (it can `esc.register` its own layers, e.g. an inline form that closes before the panel),
// the toasts / menu / confirmation controllers, the URL state (`panel`, `turn`, `run` on its own route, other query params kept) and
// the docked layout. Everything is instance state: unmounting the page closes the panel and releases listeners, the displayed-session
// registration and toasts.
export const TURN_PANEL_HOST_ATTR = 'data-turn-panel-host'

/**
 * @param {{routeName: string, extraDialogOpen?: () => boolean}} opts `routeName` = the route name of the host page (the panel closes on any other route)
 */
export function provideTurnPanelHost({ routeName, extraDialogOpen = () => false }) {
  const uiStore = useUIStore()
  const esc = providePortfolioEsc({ isDialogOpen: () => !!uiStore.activeModal || !!document.querySelector('.modal.show') || extraDialogOpen() })
  const actions = providePortfolioActions({ esc, hostRoute: routeName, rootSelector: `[${TURN_PANEL_HOST_ATTR}]` })
  const panelMode = usePortfolioPanelMode()
  const panelW = usePortfolioPanelWidth()
  const ctl = actions.turnPanel
  // docked mode (desktop split view) reserves the panel width on the host page, like the Portfolio does
  const splitDocked = computed(() => panelMode.split.value && ctl.state.open && panelW.width.value !== null)
  const hostRootAttrs = computed(() => ({
    [TURN_PANEL_HOST_ATTR]: '',
    // position: the toast stack is absolutely positioned in the host
    style: { position: 'relative', ...(splitDocked.value ? { paddingRight: `${panelW.width.value}px`, boxSizing: 'border-box' } : {}) },
  }))
  /**
   * Open the panel at the latest turn (no `turn`) or at a given one. `opener` receives focus on close; when it is gone `fallback`
   * (an element, a selector or a function returning one) does.
   */
  function openPanel(sessionId, { opener = null, fallback = null, turn = null } = {}) {
    ctl.open(sessionId, { opener, turn, fallback })
  }
  return { actions, esc, ctl, splitDocked, hostRootAttrs, openPanel, closePanel: () => ctl.close() }
}
