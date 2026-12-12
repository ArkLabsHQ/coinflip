import { createApp } from 'vue'
import App from './App.vue'
import router from './router'
import store from './store'
import { installGlobalDiagnostics } from '@/utils/diagnosticsLog'

installGlobalDiagnostics()
createApp(App).use(router).use(store).mount('#app')
