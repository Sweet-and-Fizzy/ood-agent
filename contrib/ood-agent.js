// Shows the assistant as a button and panel on every Dashboard page.
//
// Copy this file to /var/www/ood/public/ood-agent.js and add to a file in
// /etc/ood/config/ondemand.d/:
//
//   custom_javascript_files:
//     - ood-agent.js
//
// It only loads the app's own widget script, so it does not change when the
// app is upgraded. If the app is installed under another name, change the
// path below.
(function () {
  var script = document.createElement('script');
  script.type = 'module';
  script.src = '/pun/sys/ood-agent/assets/widget.js';
  document.head.appendChild(script);
})();
