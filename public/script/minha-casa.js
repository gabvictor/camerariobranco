import { initAuthModal, initGlobalAuthUI } from "./auth-modal.js";
import { initFooter } from "./footer-component.js";

initAuthModal();
initGlobalAuthUI();
initFooter();
if (window.lucide) window.lucide.createIcons();
