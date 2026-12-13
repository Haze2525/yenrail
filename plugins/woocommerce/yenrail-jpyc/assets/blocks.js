// Registers the payment method in the block checkout. No build step: plain JavaScript on the globals WordPress gives.
(function () {
  const registry = window.wc && window.wc.wcBlocksRegistry;
  const settings = (window.wc && window.wc.wcSettings && window.wc.wcSettings.getSetting('yenrail_jpyc_data', {})) || {};
  if (!registry || !window.wp || !window.wp.element) return;
  const h = window.wp.element.createElement;
  const decode = (s) => (window.wp.htmlEntities ? window.wp.htmlEntities.decodeEntities(s || '') : s || '');
  const title = decode(settings.title) || 'JPYC';
  const Content = () => h('div', null, decode(settings.description));
  registry.registerPaymentMethod({
    name: 'yenrail_jpyc',
    label: h('span', null, title),
    ariaLabel: title,
    content: h(Content),
    edit: h(Content),
    canMakePayment: () => true,
    supports: { features: ['products'] },
  });
})();
