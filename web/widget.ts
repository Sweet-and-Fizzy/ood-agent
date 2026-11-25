// The assistant as a button and panel on another page of the portal, such
// as the Dashboard's. A site loads this through the loader in dashboard/.
// It loads the page's own script, which defines the element, and adds one
// element in widget mode to the page.
await import(new URL('app.js', import.meta.url).href);

function mount(): void {
  if (document.querySelector('ood-agent-chat')) return;
  const element = document.createElement('ood-agent-chat');
  element.setAttribute('mode', 'widget');
  document.body.append(element);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
else mount();

export {};
