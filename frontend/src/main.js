import { createApp } from 'vue'
import { createPinia } from 'pinia'
import router from './router'
import App from './App.vue'
import { registerNotificationWorker, listenForNotificationClicks } from './utils/nativeNotifications'

// Import existing styles from static/
import './assets/styles.css'

// Import shared tool theme tokens
import './assets/tool-theme.css'

// Portfolio theme tokens (issue #2428)
import './assets/portfolio-theme.css'

// Create Vue app
const app = createApp(App)

// Install Pinia (state management)
const pinia = createPinia()
app.use(pinia)

// Install Vue Router
app.use(router)

// Mount app
app.mount('#app')

// Notification-only service worker (issue #2643)
registerNotificationWorker()
listenForNotificationClicks(router)
