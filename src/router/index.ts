import { createRouter, createWebHistory, type RouteRecordRaw } from 'vue-router'
import BeaconTableView from '../views/BeaconTableView.vue'
import BeaconPoolView from '../views/BeaconPoolView.vue'
import store from '../store'
import { arcadeBase } from '@/services/arcadeLane'
import { setupDestination } from './guard'

const routes: RouteRecordRaw[] = [
  { path: '/', name: 'beacon', component: BeaconTableView },
  { path: '/pool', name: 'liquidity', component: BeaconPoolView },
  { path: '/setup', name: 'setup', component: () => import('../views/SetupView.vue') },
  { path: '/how-it-works', name: 'how-it-works', component: () => import('../views/BeaconRulesView.vue') },
  { path: '/:rest(.*)*', redirect: '/' },
]

const router = createRouter({ history: createWebHistory(arcadeBase), routes })

router.beforeEach(to => {
  if (to.name === 'setup' && store.getters.isWalletInitialized) return setupDestination(to.query.returnTo, to.query.game)
})

export default router
