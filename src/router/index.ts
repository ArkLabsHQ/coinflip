import { createRouter, createWebHistory, RouteRecordRaw } from 'vue-router'
import BeaconTableView from '../views/BeaconTableView.vue'
import store from '../store'
import { redirectFor } from './guard'

const routes: Array<RouteRecordRaw> = [
  { path: '/', name: 'beacon', component: BeaconTableView },
  { path: '/pool', name: 'liquidity', component: () => import('../views/BeaconPoolView.vue') },
  {
    path: '/classic',
    name: 'play',
    component: () => import('../views/PlayView.vue'),
    meta: { requiresWallet: true }
  },
  // The full-page wallet view was superseded by WalletDrawer; the /wallet
  // deep-link now just opens the drawer (App.vue handles `?wallet=open`).
  { path: '/wallet', redirect: { path: '/', query: { wallet: 'open' } } },
  {
    path: '/history',
    name: 'history',
    component: () => import('../views/HistoryView.vue'),
    meta: { requiresWallet: true }
  },
  {
    path: '/setup',
    name: 'setup',
    component: () => import('../views/SetupView.vue')
  },
  {
    path: '/how-it-works',
    name: 'how-it-works',
    component: () => import('../views/BeaconRulesView.vue')
  },
  {
    path: '/classic-rules',
    name: 'classic-rules',
    component: () => import('../views/HowItWorksView.vue')
  },
  { path: '/bankroll', name: 'bankroll', component: () => import('../views/BankrollView.vue') },
  { path: '/rocket', redirect: '/classic' },
]

const router = createRouter({
  history: createWebHistory(process.env.BASE_URL),
  routes
})

router.beforeEach((to, _from, next) => {
  const redirect = redirectFor(to, store.getters.isWalletInitialized)
  if (redirect) next(redirect)
  else next()
})

export default router
