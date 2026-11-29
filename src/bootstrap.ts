/**
 * 应用引导（由 main.ts 在平台桥初始化完成后动态 import）。
 * 安卓原生环境必须等移动桥就绪再执行本模块：静态 import 会在
 * 初始化前求值 src/api/http.ts 的模块级 MAIN_API_BASE（见 main.ts 注释）。
 */
import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import { router } from './router'
import './style.css'

const app = createApp(App)
app.use(createPinia())
app.use(router)

app.mount('#app')
