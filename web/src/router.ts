import { createRouter, createWebHistory } from 'vue-router';
import ConsoleView from '@/views/ConsoleView.vue';
import HomeView from '@/views/HomeView.vue';

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', name: 'home', component: HomeView },
    { path: '/console', name: 'console', component: ConsoleView },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
});
