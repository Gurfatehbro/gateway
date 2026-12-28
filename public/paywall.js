/**
 * Clean UPI Checkout & Receipt Client Logic
 */
document.addEventListener('DOMContentLoaded', () => {
  const pathParts = window.location.pathname.split('/').filter(Boolean);
  const isTestRoute = window.location.pathname.startsWith('/test') || new URLSearchParams(window.location.search).get('test') === '1';
  const orderId = pathParts[pathParts.length - 1];

  let orderData = null;
  let isVerified = false;
  let timerSeconds = 300;
  let pollTimer = null;
  let countdownTimer = null;

  // Active Checkout Elements
  const paywallCard = document.getElementById('paywallCard');
  const successCard = document.getElementById('successCard');
  const merchantNameDisplay = document.getElementById('merchantNameDisplay');
  const merchantLogo = document.getElementById('merchantLogo');
  const orderRefDisplay = document.getElementById('orderRefDisplay');
  const amountDisplay = document.getElementById('amountDisplay');
  const purposeDisplay = document.getElementById('purposeDisplay');
  const dynamicQrImg = document.getElementById('dynamicQrImg');
  const upiIdDisplay = document.getElementById('upiIdDisplay');
  const copyUpiBtn = document.getElementById('copyUpiBtn');
  const paywallTimer = document.getElementById('paywallTimer');
  const radarTitle = document.getElementById('radarTitle');
  const utrToggle = document.getElementById('utrToggle');
  const utrDrawer = document.getElementById('utrDrawer');
  const manualUtrInput = document.getElementById('manualUtrInput');
  const submitUtrBtn = document.getElementById('submitUtrBtn');
  const toastBox = document.getElementById('toastBox');

  // Success Receipt Elements
  const successAmtDisplay = document.getElementById('successAmtDisplay');
  const successMerchantLine = document.getElementById('successMerchantLine');
  const receiptOrderId = document.getElementById('receiptOrderId');
  const receiptPayer = document.getElementById('receiptPayer');
  const receiptPayee = document.getElementById('receiptPayee');
  const receiptUtr = document.getElementById('receiptUtr');
  const receiptTxnId = document.getElementById('receiptTxnId');
  const receiptTime = document.getElementById('receiptTime');
  const printReceiptBtn = document.getElementById('printReceiptBtn');
  const returnMerchantBtn = document.getElementById('returnMerchantBtn');

  init();

  async function init() {
    if (!orderId || orderId === 'pay' || orderId === 'new' || orderId === 'test') {
      const urlParams = new URLSearchParams(window.location.search);
      const reqAmount = parseFloat(urlParams.get('amount')) || (isTestRoute ? 1.00 : 199.00);
      const customerName = urlParams.get('name') || 'Customer';
      const note = urlParams.get('note') || 'UPI Payment';
      await createNewDynamicOrder(reqAmount, customerName, note, isTestRoute);
      return;
    }

    try {
      const res = await fetch(`/api/v1/checkout/${orderId}?_t=${Date.now()}`, {
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache, no-store, must-revalidate' }
      });
      const data = await res.json();
      if (!data.success || !data.order) {
        showToast('Order not found. Creating a new payment…');
        const defaultAmt = isTestRoute ? 1.00 : 199.00;
        setTimeout(() => createNewDynamicOrder(defaultAmt, 'Customer', 'UPI Payment', isTestRoute), 1000);
        return;
      }

      orderData = data;
      renderOrder();

      if (data.order.status === 'PAID') {
        triggerSuccess(data.order.paymentDetails || {}, data.order);
        return;
      }

      startTimers();
      startPolling();
    } catch (_) {
      showToast('Could not load checkout order.');
    }

    setupEvents();
  }

  async function createNewDynamicOrder(amount, customerName, note, isTest) {
    try {
      const res = await fetch(`/api/v1/checkout/create?_t=${Date.now()}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount, customerName, note })
      });
      const data = await res.json();
      if (data.success && data.orderId) {
        window.location.href = isTest ? `/test/${data.orderId}` : `/pay/${data.orderId}`;
      } else {
        showToast(data.error || 'Could not create payment order.');
      }
    } catch (_) {
      showToast('Could not reach payment server.');
    }
  }

  function renderOrder() {
    const o = orderData.order;
    const m = orderData.merchant || {};
    const businessName = m.businessName || 'Verified Merchant';
    const formattedAmt = parseFloat(o.amount).toFixed(2);

    orderRefDisplay.textContent = o.orderId || o.orderCode || '';
    merchantNameDisplay.textContent = businessName;
    merchantLogo.textContent = (businessName[0] || 'P').toUpperCase();
    amountDisplay.textContent = `₹${formattedAmt}`;
    purposeDisplay.textContent = o.note || 'UPI Payment';
    document.title = `Pay ₹${formattedAmt} • ${businessName}`;

    if (o.dynamicQrDataUrl) {
      dynamicQrImg.src = o.dynamicQrDataUrl;
    }

    upiIdDisplay.textContent = m.upiId || '';

    const btnPhonePe = document.getElementById('btnPhonePe');
    if (btnPhonePe) btnPhonePe.style.display = 'flex';

    if (typeof window.setupUpiIntentLinks === 'function') {
      window.setupUpiIntentLinks(o);
    }
  }

  function setupEvents() {
    copyUpiBtn.addEventListener('click', () => {
      const text = upiIdDisplay.textContent.trim();
      if (!text) return;
      navigator.clipboard?.writeText(text).then(() => {
        copyUpiBtn.textContent = 'Copied';
        setTimeout(() => { copyUpiBtn.textContent = 'Copy'; }, 1800);
      }).catch(() => {
        showToast('Could not copy UPI ID.');
      });
    });

    utrToggle.addEventListener('click', () => {
      const isHidden = utrDrawer.classList.toggle('hidden');
      utrToggle.setAttribute('aria-expanded', String(!isHidden));
      if (!isHidden) manualUtrInput.focus();
    });

    submitUtrBtn.addEventListener('click', async () => {
      const utr = manualUtrInput.value.trim();
      if (!utr || utr.length < 6) {
        showToast('Enter a valid UTR / reference number.');
        manualUtrInput.focus();
        return;
      }

      submitUtrBtn.disabled = true;
      submitUtrBtn.textContent = 'Checking…';

      try {
        const res = await fetch('/api/v1/checkout/verify-utr', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderId, utr })
        });
        const data = await res.json();
        if (data.verified && data.order) {
          triggerSuccess(data.order.paymentDetails || {}, data.order);
        } else {
          showToast(data.message || 'Payment not found yet. Please wait a moment and try again.');
        }
      } catch (_) {
        showToast('Error checking UTR. Please try again.');
      } finally {
        submitUtrBtn.disabled = false;
        submitUtrBtn.textContent = 'Verify';
      }
    });

    printReceiptBtn.addEventListener('click', () => window.print());
    returnMerchantBtn.addEventListener('click', () => {
      window.location.href = '/';
    });
  }

  function startPolling() {
    pollTimer = setInterval(async () => {
      if (isVerified) return clearInterval(pollTimer);
      await checkStatusNow();
    }, 1500);

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && !isVerified) {
        checkStatusNow();
      }
    });

    window.addEventListener('focus', () => {
      if (!isVerified) checkStatusNow();
    });
  }

  async function checkStatusNow() {
    try {
      const res = await fetch(`/api/v1/checkout/status/${orderId}?_t=${Date.now()}`, {
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache, no-store, must-revalidate' }
      });
      const data = await res.json();
      if (data.verified && data.order) {
        if (data.merchant && (!orderData || !orderData.merchant)) {
          orderData = orderData || {};
          orderData.merchant = data.merchant;
        }
        triggerSuccess(data.order.paymentDetails || {}, data.order);
      }
    } catch (_) {
      if (radarTitle) radarTitle.textContent = 'Reconnecting…';
    }
  }

  function startTimers() {
    countdownTimer = setInterval(() => {
      if (isVerified) return clearInterval(countdownTimer);
      timerSeconds--;
      if (timerSeconds <= 0) {
        timerSeconds = 300;
      }
      const mins = Math.floor(timerSeconds / 60);
      const secs = timerSeconds % 60;
      paywallTimer.textContent = `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
    }, 1000);
  }

  function triggerSuccess(payment, order) {
    if (isVerified) return;
    isVerified = true;

    clearInterval(pollTimer);
    clearInterval(countdownTimer);

    const amt = parseFloat(order.amount || 0).toFixed(2);
    const merchantName = (orderData && orderData.merchant && orderData.merchant.businessName) || 'Verified Merchant';
    const utrVal = (payment && payment.utr) || (order.paymentDetails && order.paymentDetails.utr) || 'Verified';
    const txnVal = (payment && payment.txnId) || (order.paymentDetails && order.paymentDetails.txnId) || '—';
    const payerVal = (payment && (payment.senderName || payment.sender)) || (order && order.customerName) || 'UPI Customer';
    const validDate = (payment && (payment.date || payment.timestamp)) || (order && order.verifiedAt) || Date.now();

    successAmtDisplay.textContent = `₹${amt}`;
    if (successMerchantLine) successMerchantLine.textContent = `Paid to ${merchantName}`;
    receiptOrderId.textContent = order.orderId || '—';
    receiptUtr.textContent = utrVal;
    receiptTxnId.textContent = txnVal;
    receiptPayer.textContent = payerVal;
    receiptPayee.textContent = merchantName;
    receiptTime.textContent = new Date(validDate).toLocaleString([], {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });

    paywallCard.classList.add('hidden');
    successCard.classList.remove('hidden');
    document.title = `Payment Successful • ₹${amt}`;

    // Re-bind receipt actions cleanly even if order was already PAID on initial load
    printReceiptBtn.onclick = () => window.print();
    returnMerchantBtn.onclick = () => { window.location.href = '/'; };
  }

  function showToast(msg) {
    const t = document.createElement('div');
    t.className = 'toast';
    t.textContent = msg;
    toastBox.appendChild(t);
    setTimeout(() => t.remove(), 3000);
  }
});
