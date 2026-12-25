import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  Image,
  ImageBackground,
  I18nManager,
  Linking,
  Modal,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StatusBar,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import * as Print from 'expo-print';
import * as Sharing from 'expo-sharing';
import * as Notifications from 'expo-notifications';
import * as Device from 'expo-device';
import * as Location from 'expo-location';
import { useFonts } from 'expo-font';
import { SymbolView } from 'expo-symbols';
import app from './app.json';

const BASE = String(app.expo.extra?.apiBaseUrl || 'https://zomorodegg.com').replace(/\/$/, '');
const ACCESS_KEY = 'zomorod.auth.access.v1';
const REFRESH_KEY = 'zomorod.auth.refresh.v1';
const INSTALLATION_KEY = 'zomorod.installation.id.v1';
const PENDING_ORDER_KEY = 'zomorod.pending.order.v1';
const CACHE_KEY = 'zomorod.bootstrap.cache.v2';
let fontReady = false;
const FONT = {
  regular: 'VazirmatnRegular',
  medium: 'VazirmatnMedium',
  bold: 'VazirmatnBold',
};

// All Persian text uses explicit RTL writing direction. Native layout is kept
// stable across devices; we do not force a process-wide RTL restart.
I18nManager.allowRTL(true);

let tokenCache = null;
let tokenLoadPromise = null;
let refreshPromise = null;
let installationIdPromise = null;
let ui = null;

const abs = value => {
  if (!value) return null;
  const text = String(value).trim();
  if (/^https:\/\//i.test(text)) return text;
  if (text.startsWith('/') && !text.startsWith('//')) return BASE + text;
  return null;
};

const number = value => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};
const money = value => `${Math.max(0, number(value)).toLocaleString('fa-IR')} تومان`;
const priceForQuantity = (product, quantity) => {
  const tiers = Array.isArray(product?.priceTiers) ? product.priceTiers : [];
  const eligible = tiers.filter(t => number(t.minQuantity) <= quantity && (t.maxQuantity == null || number(t.maxQuantity) >= quantity)).sort((a,b) => number(b.minQuantity)-number(a.minQuantity));
  return eligible.length ? number(eligible[0].unitPrice) : number(product?.price);
};
const faNumber = value => Math.max(0, number(value)).toLocaleString('fa-IR');

const STATUS = {
  new: 'ثبت شده',
  processing: 'در حال آماده‌سازی',
  packed: 'بسته‌بندی شده',
  shipped: 'ارسال شده',
  delivered: 'تحویل شده',
  cancelled: 'لغو شده',
};

const PAYMENT = {
  unpaid: 'پرداخت‌نشده',
  pending_review: 'در انتظار بررسی',
  paid: 'پرداخت‌شده',
  expired: 'منقضی‌شده',
  failed: 'ناموفق',
  refunded: 'بازپرداخت‌شده',
};

const TAB_SYMBOLS = {
  home: { ios: 'house.fill', android: 'home', web: 'home' },
  cart: { ios: 'cart.fill', android: 'shopping_cart', web: 'shopping_cart' },
  orders: { ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' },
  account: { ios: 'person.crop.circle.fill', android: 'account_circle', web: 'account_circle' },
};

function olderVersion(current, minimum) {
  const a = String(current || '0.0.0').split('.').map(Number);
  const b = String(minimum || '0.0.0').split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const left = Number.isFinite(a[i]) ? a[i] : 0;
    const right = Number.isFinite(b[i]) ? b[i] : 0;
    if (left !== right) return left < right;
  }
  return false;
}

async function getTokens() {
  if (tokenCache) return tokenCache;
  if (!tokenLoadPromise) {
    tokenLoadPromise = Promise.all([
      SecureStore.getItemAsync(ACCESS_KEY),
      SecureStore.getItemAsync(REFRESH_KEY),
    ]).then(([access, refresh]) => {
      tokenCache = { access: access || '', refresh: refresh || '' };
      return tokenCache;
    }).finally(() => {
      tokenLoadPromise = null;
    });
  }
  return tokenLoadPromise;
}

async function saveTokens(result) {
  const next = {
    access: String(result?.accessToken || ''),
    refresh: String(result?.refreshToken || ''),
  };
  if (!next.access || !next.refresh) throw new Error('سرور توکن ورود اپلیکیشن را برنگرداند.');
  tokenCache = next;
  await Promise.all([
    SecureStore.setItemAsync(ACCESS_KEY, next.access),
    SecureStore.setItemAsync(REFRESH_KEY, next.refresh),
  ]);
}

async function clearTokens() {
  tokenCache = { access: '', refresh: '' };
  await Promise.all([
    SecureStore.deleteItemAsync(ACCESS_KEY),
    SecureStore.deleteItemAsync(REFRESH_KEY),
  ]);
}

async function refreshTokens() {
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    const current = await getTokens();
    if (!current.refresh) throw new Error('نشست اپلیکیشن پایان یافته است؛ دوباره وارد شوید.');
    try {
      const response = await fetch(`${BASE}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: current.refresh }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(data.error || 'تمدید نشست ناموفق بود.');
        error.status = response.status;
        throw error;
      }
      await saveTokens(data);
      return data;
    } catch (error) {
      if (error.status === 401 || error.status === 403) await clearTokens();
      throw error;
    }
  })().finally(() => {
    refreshPromise = null;
  });
  return refreshPromise;
}

async function api(path, body, extraHeaders = {}, mayRefresh = true, methodOverride = '') {
  const current = await getTokens();
  const headers = { Accept: 'application/json', ...extraHeaders };
  const options = { method: methodOverride || (body === undefined ? 'GET' : 'POST'), headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  if (current.access) headers.Authorization = `Bearer ${current.access}`;

  const response = await fetch(`${BASE}${path}`, options);
  if (response.status === 401 && mayRefresh && current.refresh && path !== '/api/v1/auth/refresh') {
    await refreshTokens();
    return api(path, body, extraHeaders, false, methodOverride);
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || `خطای سرور (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return data;
}

function makeRequestKey() {
  const random = () => Math.random().toString(36).slice(2, 12);
  return `android-${Date.now()}-${random()}-${random()}`;
}

async function getInstallationId() {
  if (!installationIdPromise) {
    installationIdPromise = (async () => {
      let id = await AsyncStorage.getItem(INSTALLATION_KEY);
      if (!id) {
        id = `android-${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
        await AsyncStorage.setItem(INSTALLATION_KEY, id);
      }
      return id;
    })().finally(() => {
      installationIdPromise = null;
    });
  }
  return installationIdPromise;
}

async function registerDevice() {
  try {
    const installationId = await getInstallationId();
    await api('/api/mobile-app/devices/register', {
      installationId,
      platform: Platform.OS === 'ios' ? 'ios' : 'android',
      version: app.expo.version,
    });
  } catch (_) {
    // Device registration is telemetry only and must never block shopping.
  }
}

async function registerPushNotifications() {
  try {
    if (!Device.isDevice) return false;
    if (Platform.OS === 'android') await Notifications.setNotificationChannelAsync('orders', { name: 'سفارش‌های زمرد', importance: Notifications.AndroidImportance.MAX, vibrationPattern: [0, 250, 250, 250], lightColor: '#087447' });
    const projectId = app.expo.extra?.eas?.projectId;
    if (!projectId) return false; // Set this after running `eas project:init` and adding FCM credentials.
    let permission = await Notifications.getPermissionsAsync();
    if (permission.status !== 'granted') permission = await Notifications.requestPermissionsAsync();
    if (permission.status !== 'granted') return false;
    const push = await Notifications.getExpoPushTokenAsync({ projectId });
    const installationId = await getInstallationId();
    await api('/api/v1/customer/push/register', { expoPushToken: push.data, installationId, platform: Platform.OS === 'ios' ? 'ios' : 'android' });
    return true;
  } catch (_) { return false; }
}

Notifications.setNotificationHandler({ handleNotification: async () => ({ shouldShowAlert: true, shouldPlaySound: true, shouldSetBadge: true, shouldShowBanner: true, shouldShowList: true }) });

function fontFamilyFor(style = {}) {
  if (!fontReady) return undefined;
  const weight = String(style.fontWeight || '400');
  if (weight === 'bold' || Number(weight) >= 650) return FONT.bold;
  if (weight === 'medium' || Number(weight) >= 500) return FONT.medium;
  return FONT.regular;
}

const T = ({ s = {}, ...props }) => {
  const { fontWeight, fontSize, lineHeight, ...rest } = s;
  const scale = number(ui?.fontScale) || 1;
  const lineScale = number(ui?.lineHeight) || 1.65;
  const size = fontSize === undefined ? 14 : fontSize;
  return (
    <Text
      {...props}
      maxFontSizeMultiplier={1.25}
      style={[
        {
          color: '#1d3427',
          textAlign: 'right',
          writingDirection: 'rtl',
          fontFamily: fontFamilyFor({ fontWeight }),
          fontSize: Math.round(size * scale),
          lineHeight: Math.round((lineHeight || size * lineScale) * scale),
          includeFontPadding: false,
        },
        rest,
      ]}
    />
  );
};

const Card = ({ children, style }) => {
  const radius = number(ui?.radius) || 18;
  const cardStyle = ui?.cardStyle || 'elevated';
  return (
    <View
      style={[
        {
          backgroundColor: '#fff',
          padding: 13,
          borderRadius: radius,
          marginBottom: 11,
          gap: 7,
          borderWidth: cardStyle === 'outlined' ? 1 : 0,
          borderColor: '#dfe8e1',
          elevation: cardStyle === 'elevated' ? 2 : 0,
          shadowColor: '#102d1d',
          shadowOpacity: cardStyle === 'elevated' ? 0.07 : 0,
          shadowRadius: 8,
          shadowOffset: { width: 0, height: 3 },
        },
        style,
      ]}
    >
      {children}
    </View>
  );
};

const Btn = ({ title, onPress, disabled, secondary = false, small = false, style }) => (
  <Pressable
    accessibilityRole="button"
    onPress={onPress}
    disabled={disabled}
    style={({ pressed }) => [
      {
        backgroundColor: secondary ? '#eaf2ec' : (ui?.primary || '#075b35'),
        opacity: disabled ? 0.42 : pressed ? 0.78 : 1,
        paddingVertical: small ? 8 : 11,
        paddingHorizontal: small ? 12 : 14,
        borderRadius: Math.min(28, number(ui?.radius) || 18),
        alignItems: 'center',
        justifyContent: 'center',
      },
      style,
    ]}
  >
    <T s={{ color: secondary ? (ui?.primary || '#075b35') : '#fff', textAlign: 'center', fontWeight: '700', fontSize: small ? 12 : 13 }}>
      {title}
    </T>
  </Pressable>
);

const Input = props => (
  <TextInput
    placeholderTextColor="#829087"
    selectionColor={ui?.primary || '#075b35'}
    {...props}
    style={[
      {
        borderWidth: 1,
        borderColor: '#d7e1d9',
        borderRadius: 12,
        paddingHorizontal: 12,
        paddingVertical: 11,
        textAlign: 'right',
        writingDirection: 'rtl',
        color: '#1d3427',
        fontFamily: fontReady ? FONT.regular : undefined,
        fontSize: 14,
        backgroundColor: '#fff',
        minHeight: 46,
      },
      props.style,
    ]}
  />
);

function Login({ onDone }) {
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    setMessage('');
    try {
      if (!sent) {
        const result = await api('/api/v1/auth/otp/request', { phone });
        setMessage(result.message || 'کد تأیید برای شما ارسال شد.');
        setSent(true);
      } else {
        const result = await api('/api/v1/auth/otp/verify', { phone, code });
        await saveTokens(result);
        await onDone(result.customer);
      }
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <T s={{ fontWeight: 'bold', fontSize: 17 }}>ورود به حساب کاربری</T>
      <T s={{ color: '#728078', fontSize: 12 }}>برای مشاهده سفارش‌ها و تکمیل خرید وارد حساب خود شوید.</T>
      <Input
        placeholder={ui?.texts?.phone || 'شماره موبایل ۰۹۱۲۳۴۵۶۷۸۹'}
        keyboardType="phone-pad"
        autoComplete="tel"
        value={phone}
        onChangeText={setPhone}
        maxLength={14}
      />
      {sent && (
        <Input
          placeholder={ui?.texts?.otpCode || 'کد ۶ رقمی پیامک‌شده'}
          keyboardType="number-pad"
          value={code}
          onChangeText={setCode}
          maxLength={6}
        />
      )}
      <Btn
        title={busy ? 'لطفاً صبر کنید…' : sent ? 'تأیید و ورود' : 'دریافت کد ورود'}
        onPress={submit}
        disabled={busy || !phone.trim() || (sent && code.trim().length !== 6)}
      />
      {!!message && <T s={{ color: '#66756c', fontSize: 12 }}>{message}</T>}
    </Card>
  );
}


const ACCOUNT_MENU = [
  ['profile', 'اطلاعات حساب', 'person.crop.circle'],
  ['addresses', 'نشانی‌های من', 'map-pin'],
  ['orders', 'سفارش‌ها و فاکتورها', 'receipt'],
  ['wallet', 'کیف پول و تراکنش‌ها', 'wallet'],
  ['notifications', 'اعلان‌ها', 'bell'],
  ['support', 'پشتیبانی و تیکت‌ها', 'message-circle'],
  ['security', 'امنیت و دستگاه‌ها', 'shield-check'],
  ['driver', 'ورود پیک و ارسال‌ها', 'truck'],
];

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
}
function invoiceMarkup(payload) {
  const invoice = payload?.invoice || {};
  const items = Array.isArray(invoice.items) ? invoice.items : [];
  const rows = items.map((item, index) => `<tr><td>${index + 1}</td><td>${escapeHtml(item.title || 'محصول')}</td><td>${Number(item.quantity || 0).toLocaleString('fa-IR')}</td><td>${Number(item.price || 0).toLocaleString('fa-IR')}</td><td>${(Number(item.quantity || 0) * Number(item.price || 0)).toLocaleString('fa-IR')}</td></tr>`).join('');
  const status = ({new:'ثبت شده',processing:'در حال آماده‌سازی',packed:'بسته‌بندی شده',shipped:'ارسال شده',delivered:'تحویل شده',cancelled:'لغو شده'})[invoice.status] || invoice.status || '—';
  const payment = invoice.payment_status === 'paid' ? 'پرداخت‌شده' : 'در انتظار پرداخت';
  return `<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>
    @page{size:A4;margin:16mm}*{box-sizing:border-box}body{font-family:Tahoma,Arial,sans-serif;color:#1f3428;direction:rtl;margin:0;font-size:12px;line-height:2.1}
    .head{display:flex;justify-content:space-between;align-items:center;border-bottom:3px solid #087447;padding-bottom:15px;margin-bottom:18px}.brand{font-size:24px;font-weight:bold;color:#087447}.muted{color:#6b7c70}.box{border:1px solid #dce8de;border-radius:10px;padding:12px;margin:10px 0}table{width:100%;border-collapse:collapse;margin-top:16px}th{background:#eef5ef;color:#145c39}td,th{padding:9px 7px;border:1px solid #dfe8e1;text-align:right}tfoot td{font-weight:bold}.total{font-size:18px;color:#087447;font-weight:bold}.foot{margin-top:28px;border-top:1px dashed #aab9ae;padding-top:12px;text-align:center;color:#6b7c70}
    </style></head><body><div class="head"><div><div class="brand">زمرد</div><div class="muted">فاکتور فروش تخم‌مرغ</div></div><div><b>شماره فاکتور:</b> ${escapeHtml(invoice.order_code)}<br><b>تاریخ:</b> ${escapeHtml(new Date(invoice.created_at || Date.now()).toLocaleDateString('fa-IR'))}</div></div>
    <div class="box"><b>خریدار:</b> ${escapeHtml(invoice.customer_name)}<br><b>تلفن:</b> ${escapeHtml(invoice.phone)}<br><b>نشانی:</b> ${escapeHtml(invoice.address)}<br><b>وضعیت سفارش:</b> ${escapeHtml(status)} · <b>وضعیت پرداخت:</b> ${escapeHtml(payment)}</div>
    <table><thead><tr><th>ردیف</th><th>شرح کالا</th><th>تعداد</th><th>قیمت واحد (تومان)</th><th>مبلغ (تومان)</th></tr></thead><tbody>${rows}</tbody><tfoot><tr><td colspan="4">جمع کالاها</td><td>${Number(invoice.subtotal || 0).toLocaleString('fa-IR')}</td></tr><tr><td colspan="4">هزینه ارسال</td><td>${Number(invoice.delivery_fee || 0).toLocaleString('fa-IR')}</td></tr><tr><td colspan="4" class="total">مبلغ نهایی</td><td class="total">${Number(invoice.total || 0).toLocaleString('fa-IR')} تومان</td></tr></tfoot></table>
    <div class="foot">از خرید شما سپاسگزاریم · زمرد، تازگی از مزرعه تا خانه</div></body></html>`;
}

function NativeAccount({ me, orders, onLogout, mobile, initialScreen = 'menu' }) {
  const [screen, setScreen] = useState(initialScreen);
  const [editingAddressId, setEditingAddressId] = useState(null);
  const [trackingData, setTrackingData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [profile, setProfile] = useState({ full_name: me?.full_name || '', email: me?.email || '' });
  const [addresses, setAddresses] = useState([]);
  const [addressForm, setAddressForm] = useState({ title: 'خانه', province: '', city: '', address: '', postal_code: '', recipient_name: me?.full_name || '', recipient_phone: me?.phone || '', is_default: false });
  const [wallet, setWallet] = useState(null);
  const [notifications, setNotifications] = useState([]);
  const [tickets, setTickets] = useState([]);
  const [ticketForm, setTicketForm] = useState({ subject: '', message: '', category: 'general', orderId: '' });
  const [selectedTicket, setSelectedTicket] = useState(null);
  const [ticketMessages, setTicketMessages] = useState([]);
  const [reply, setReply] = useState('');
  const [sessions, setSessions] = useState([]);
  const [driverMode, setDriverMode] = useState(false);
  const [driverOrders, setDriverOrders] = useState([]);
  const [accountOrders, setAccountOrders] = useState(Array.isArray(orders) ? orders : []);

  const loadScreen = async () => {
    setBusy(true); setMessage('');
    try {
      if (screen === 'orders') {
        const result = await api('/api/v1/customer/orders'); setAccountOrders(result.items || []);
      } else if (screen === 'profile') {
        const result = await api('/api/v1/customer/me');
        setProfile({ full_name: result.full_name || '', email: result.email || '' });
      } else if (screen === 'addresses') {
        setAddresses(await api('/api/v1/customer/addresses'));
      } else if (screen === 'wallet') {
        setWallet(await api('/api/v1/customer/wallet'));
      } else if (screen === 'notifications') {
        const result = await api('/api/v1/customer/notifications'); setNotifications(result.items || []);
      } else if (screen === 'support') {
        const result = await api('/api/v1/customer/support/tickets'); setTickets(result.items || []);
      } else if (screen === 'security') {
        const result = await api('/api/customer/sessions'); setSessions(Array.isArray(result) ? result : (result.items || []));
      }
    } catch (error) { setMessage(error.message || 'دریافت اطلاعات ناموفق بود.'); }
    finally { setBusy(false); }
  };

  useEffect(() => { if (screen !== 'menu' && screen !== 'driver' && screen !== 'tracking') loadScreen(); }, [screen]);

  const trackedOrderId = trackingData?.order?.id;
  useEffect(() => {
    if (screen !== 'tracking' || !trackedOrderId) return undefined;
    let active = true;
    const timer = setInterval(async () => {
      if (AppState.currentState !== 'active') return;
      try {
        const fresh = await api(`/api/v1/customer/orders/${trackedOrderId}/tracking`);
        if (active) setTrackingData(fresh);
      } catch (_) { /* Keep the last valid tracking snapshot visible. */ }
    }, 30000);
    return () => { active = false; clearInterval(timer); };
  }, [screen, trackedOrderId]);

  const saveProfile = async () => {
    setBusy(true); setMessage('');
    try { const result = await api('/api/v1/customer/profile', profile, {}, true, 'PATCH'); setProfile({ full_name: result.full_name || '', email: result.email || '' }); setMessage('اطلاعات حساب ذخیره شد.'); }
    catch (error) { setMessage(error.message); } finally { setBusy(false); }
  };
  const saveAddress = async () => {
    setBusy(true); setMessage('');
    try {
      const path = editingAddressId ? `/api/customer/addresses/${editingAddressId}` : '/api/v1/customer/addresses';
      await api(path, addressForm, {}, true, editingAddressId ? 'PUT' : 'POST');
      setEditingAddressId(null);
      setAddressForm({ title: 'خانه', province: '', city: '', address: '', postal_code: '', recipient_name: me?.full_name || '', recipient_phone: me?.phone || '', is_default: false });
      const rows = await api('/api/v1/customer/addresses'); setAddresses(Array.isArray(rows) ? rows : []);
      setMessage(editingAddressId ? 'نشانی ویرایش شد.' : 'نشانی با موفقیت ثبت شد.');
    } catch (error) { setMessage(error.message); } finally { setBusy(false); }
  };
  const editAddress = item => {
    setEditingAddressId(item.id);
    setAddressForm({ title:item.title||'', province:item.province||'', city:item.city||'', address:item.address||'', postal_code:item.postal_code||'', recipient_name:item.recipient_name||'', recipient_phone:item.recipient_phone||'', is_default:Boolean(item.is_default) });
  };
  const deleteAddress = item => Alert.alert('حذف نشانی', `نشانی «${item.title}» حذف شود؟`, [
    { text:'انصراف', style:'cancel' },
    { text:'حذف نشانی', style:'destructive', onPress: async()=>{ setBusy(true); try { await api(`/api/customer/addresses/${item.id}`, undefined, {}, true, 'DELETE'); setAddresses(rows=>rows.filter(x=>x.id!==item.id)); setMessage('نشانی حذف شد.'); } catch(error) { setMessage(error.message); } finally { setBusy(false); } } },
  ]);
  const setDefaultAddress = async item => {
    setBusy(true); try { await api(`/api/customer/addresses/${item.id}`, { ...item, is_default:true }, {}, true, 'PUT'); const rows=await api('/api/v1/customer/addresses'); setAddresses(Array.isArray(rows)?rows:[]); setMessage('نشانی پیش‌فرض تغییر کرد.'); } catch(error) { setMessage(error.message); } finally { setBusy(false); }
  };
  const makeInvoice = async order => {
    setBusy(true); setMessage('');
    try {
      const result = await api(`/api/v1/customer/orders/${order.id}/invoice`);
      const file = await Print.printToFileAsync({ html: invoiceMarkup(result), width: 595, height: 842, base64: false });
      if (await Sharing.isAvailableAsync()) await Sharing.shareAsync(file.uri, { mimeType: 'application/pdf', dialogTitle: 'فاکتور سفارش زمرد' });
      else setMessage(`فاکتور PDF ساخته شد: ${file.uri}`);
    } catch (error) { setMessage(error.message || 'ساخت فاکتور PDF انجام نشد.'); }
    finally { setBusy(false); }
  };
  const viewTicket = async ticket => {
    setBusy(true); setMessage('');
    try { const result = await api(`/api/v1/customer/support/tickets/${ticket.id}`); setSelectedTicket(result.ticket); setTicketMessages(result.messages || []); }
    catch (error) { setMessage(error.message); }
    finally { setBusy(false); }
  };
  const createTicket = async () => {
    setBusy(true); setMessage('');
    try { await api('/api/v1/customer/support/tickets', ticketForm); setTicketForm({ subject: '', message: '', category: 'general', orderId: '' }); await loadScreen(); setMessage('تیکت پشتیبانی ثبت شد.'); }
    catch (error) { setMessage(error.message); }
    finally { setBusy(false); }
  };
  const sendReply = async () => {
    if (!selectedTicket || !reply.trim()) return;
    setBusy(true); setMessage('');
    try { await api(`/api/v1/customer/support/tickets/${selectedTicket.id}/messages`, { message: reply }); setReply(''); await viewTicket(selectedTicket); }
    catch (error) { setMessage(error.message); }
    finally { setBusy(false); }
  };
  const readNotification = async item => {
    try { await api(`/api/v1/customer/notifications/${item.id}/read`, {}, {}, true, 'PATCH'); setNotifications(rows => rows.map(x => x.id === item.id ? { ...x, read_at: new Date().toISOString() } : x)); }
    catch (error) { setMessage(error.message); }
  };
  const openTracking = async order => {
    setBusy(true); setMessage('');
    try { const result = await api(`/api/v1/customer/orders/${order.id}/tracking`); setTrackingData(result); setScreen('tracking'); }
    catch (error) { setMessage(error.message); }
    finally { setBusy(false); }
  };

  const back = () => { setSelectedTicket(null); setMessage(''); setScreen('menu'); };
  if (screen === 'menu') return <View>
    <Card style={{ backgroundColor: '#eaf4ed' }}>
      <T s={{ fontSize: 20, fontWeight: 'bold', color: '#075b35' }}>{me?.full_name || 'مشتری زمرد'}</T>
      <T s={{ color: '#61756a' }}>{me?.phone || ''} · حساب کاربری امن</T>
      <T s={{ color: '#61756a', fontSize: 11 }}>{me?.customer_type === 'wholesale' && me?.wholesale_approved ? 'حساب همکار / عمده' : 'حساب مشتری'}</T>
    </Card>
    {ACCOUNT_MENU.map(([key, title, icon]) => <Pressable key={key} onPress={() => { setScreen(key); setMessage(''); setSelectedTicket(null); }} style={({pressed})=>({backgroundColor:'#fff',padding:15,borderRadius:16,marginBottom:9,flexDirection:'row-reverse',alignItems:'center',gap:12,opacity:pressed?.7:1,borderWidth:1,borderColor:'#edf1ed'})}>
      <View style={{width:40,height:40,borderRadius:13,backgroundColor:'#edf6ef',alignItems:'center',justifyContent:'center'}}><T s={{fontSize:18,color:'#087447'}}> {key==='profile'?'●':key==='addresses'?'⌖':key==='orders'?'▤':key==='wallet'?'◈':key==='notifications'?'◉':key==='support'?'✉':key==='security'?'◆':'➜'} </T></View>
      <View style={{flex:1}}><T s={{fontWeight:'bold'}}>{title}</T><T s={{fontSize:11,color:'#849187'}}>{key==='orders'?'پیگیری، تاریخچه و دریافت PDF':key==='support'?'ثبت درخواست و گفتگو با پشتیبانی':'مدیریت مستقل در اپلیکیشن'}</T></View>
      <T s={{color:'#91a095'}}>‹</T>
    </Pressable>)}
    <Btn secondary title="خروج از حساب این دستگاه" onPress={onLogout} />
  </View>;

  if (screen === 'driver') return <DriverHub onBack={back} />;

  return <View>
    <View style={{flexDirection:'row-reverse',alignItems:'center',justifyContent:'space-between',marginBottom:10}}><T s={{fontSize:18,fontWeight:'bold'}}>{ACCOUNT_MENU.find(x=>x[0]===screen)?.[1] || 'حساب من'}</T><Btn small secondary title="بازگشت" onPress={back}/></View>
    {busy && <T s={{color:'#68786e'}}>در حال دریافت اطلاعات…</T>}
    {screen === 'profile' && <Card><T s={{fontWeight:'bold'}}>اطلاعات شخصی</T><Input placeholder="نام و نام خانوادگی" value={profile.full_name} onChangeText={v=>setProfile(x=>({...x,full_name:v}))}/><Input placeholder="ایمیل (اختیاری)" autoCapitalize="none" keyboardType="email-address" value={profile.email} onChangeText={v=>setProfile(x=>({...x,email:v}))}/><Input editable={false} value={me?.phone || ''}/><Btn title="ذخیره اطلاعات" disabled={busy} onPress={saveProfile}/></Card>}
    {screen === 'addresses' && <><Card><T s={{fontWeight:'bold'}}>نشانی‌های ثبت‌شده</T>{addresses.map(a=><View key={a.id} style={{padding:12,borderRadius:14,backgroundColor:'#f5f8f5',gap:5}}><T s={{fontWeight:'bold'}}>{a.title} {a.is_default?'· پیش‌فرض':''}</T><T>{[a.province,a.city].filter(Boolean).join(' · ')} · {a.address}</T><T s={{fontSize:11,color:'#718078'}}>{a.recipient_name} · {a.recipient_phone}</T><View style={{flexDirection:'row-reverse',gap:7,flexWrap:'wrap'}}><Btn small secondary title="ویرایش" onPress={()=>editAddress(a)}/><Btn small secondary title="پیش‌فرض کردن" disabled={Boolean(a.is_default)||busy} onPress={()=>setDefaultAddress(a)}/><Btn small secondary title="حذف" onPress={()=>deleteAddress(a)} /></View></View>)}{!addresses.length&&<T>هنوز نشانی ثبت نشده است.</T>}</Card><Card><T s={{fontWeight:'bold'}}>{editingAddressId?'ویرایش نشانی':'افزودن نشانی جدید'}</T><Input placeholder="عنوان؛ خانه یا محل کار" value={addressForm.title} onChangeText={v=>setAddressForm(x=>({...x,title:v}))}/><Input placeholder="استان" value={addressForm.province} onChangeText={v=>setAddressForm(x=>({...x,province:v}))}/><Input placeholder="شهر" value={addressForm.city} onChangeText={v=>setAddressForm(x=>({...x,city:v}))}/><Input placeholder="نام گیرنده" value={addressForm.recipient_name} onChangeText={v=>setAddressForm(x=>({...x,recipient_name:v}))}/><Input placeholder="شماره گیرنده" keyboardType="phone-pad" value={addressForm.recipient_phone} onChangeText={v=>setAddressForm(x=>({...x,recipient_phone:v}))}/><Input placeholder="کد پستی ۱۰ رقمی" keyboardType="number-pad" value={addressForm.postal_code} onChangeText={v=>setAddressForm(x=>({...x,postal_code:v}))}/><Input placeholder="نشانی کامل" multiline value={addressForm.address} onChangeText={v=>setAddressForm(x=>({...x,address:v}))}/><Btn title={busy?'در حال ذخیره…':editingAddressId?'ذخیره ویرایش':'ذخیره نشانی'} onPress={saveAddress} disabled={busy||!addressForm.address.trim()||!addressForm.city.trim()}/>{!!editingAddressId&&<Btn secondary title="لغو ویرایش" onPress={()=>{setEditingAddressId(null);setAddressForm({title:'خانه',province:'',city:'',address:'',postal_code:'',recipient_name:me?.full_name||'',recipient_phone:me?.phone||'',is_default:false});}}/>}</Card></>}
    {screen === 'orders' && <Card><T s={{fontWeight:'bold'}}>سفارش‌های من</T>{accountOrders.map(o=><View key={o.id} style={{borderBottomWidth:1,borderBottomColor:'#edf1ed',paddingVertical:10,gap:6}}><View style={{flexDirection:'row-reverse',justifyContent:'space-between'}}><T s={{fontWeight:'bold'}}>{o.order_code}</T><T s={{fontWeight:'bold',color:'#087447'}}>{money(o.total)}</T></View><T s={{fontSize:11,color:'#6f7d73'}}>{STATUS[o.status]||o.status} · {PAYMENT[o.payment_status]||o.payment_status}</T><View style={{flexDirection:'row-reverse',gap:8}}><View style={{flex:1}}><Btn small secondary title="پیگیری ارسال" onPress={()=>openTracking(o)}/></View><View style={{flex:1}}><Btn small title="دریافت فاکتور PDF" onPress={()=>makeInvoice(o)}/></View></View></View>)}{!accountOrders.length&&<T>هنوز سفارشی ندارید.</T>}</Card>}
    {screen === 'tracking' && <Card><T s={{fontWeight:'bold'}}>رهگیری سفارش {trackingData?.order?.order_code || ''}</T><T s={{color:'#68786e'}}>وضعیت فعلی: {STATUS[trackingData?.order?.status] || trackingData?.order?.status || 'در انتظار ثبت'}</T>{(trackingData?.history||[]).map((item,index)=><View key={`h-${index}`} style={{flexDirection:'row-reverse',gap:10,alignItems:'flex-start',paddingVertical:8}}><View style={{width:12,height:12,borderRadius:6,backgroundColor:'#0b8152',marginTop:5}}/><View style={{flex:1}}><T s={{fontWeight:'bold'}}>{STATUS[item.to_status]||item.to_status}</T><T s={{fontSize:10,color:'#819087'}}>{new Date(item.created_at).toLocaleString('fa-IR')}</T>{!!item.note&&<T s={{fontSize:12}}>{item.note}</T>}</View></View>)}{(trackingData?.deliveryEvents||[]).filter(item=>item.status!=='location').map((item,index)=><View key={`d-${index}`} style={{flexDirection:'row-reverse',gap:9,paddingVertical:6}}><View style={{width:9,height:9,borderRadius:5,backgroundColor:'#d39b30',marginTop:6}}/><View style={{flex:1}}><T s={{fontWeight:'bold'}}>{{assigned:'تخصیص به پیک',picked_up:'تحویل گرفتن مرسوله',on_route:'شروع ارسال',delivered:'تحویل نهایی',failed:'عدم موفقیت در تحویل',returned:'بازگشت مرسوله'}[item.status]||item.status}</T><T s={{fontSize:10,color:'#829087'}}>{new Date(item.created_at).toLocaleString('fa-IR')} · {item.note||''}</T></View></View>)}{trackingData?.delivery?<View style={{backgroundColor:'#edf6ef',padding:12,borderRadius:12,gap:5}}><T s={{fontWeight:'bold'}}>اطلاعات پیک</T><T>{trackingData.delivery.driver_name||'پیک تخصیص‌یافته'} · {trackingData.delivery.driver_phone||''}</T><T>وضعیت ارسال: {trackingData.delivery.status}</T><T>زمان تخمینی: {trackingData.delivery.estimated_at?new Date(trackingData.delivery.estimated_at).toLocaleString('fa-IR'):'تعیین نشده'}</T>{(()=>{const point=[...(trackingData.deliveryEvents||[])].reverse().find(e=>e.status==='location'&&e.lat!=null&&e.lng!=null);return point?<><T s={{fontSize:11,color:'#64776a'}}>آخرین موقعیت ثبت‌شده پیک · {new Date(point.created_at).toLocaleTimeString('fa-IR')}</T><Btn secondary title="مشاهده موقعیت روی نقشه" onPress={()=>Linking.openURL(`https://www.google.com/maps?q=${point.lat},${point.lng}`)}/></>:<T s={{fontSize:11,color:'#738178'}}>موقعیت زنده هنوز دریافت نشده است.</T>;})()}</View>:<T s={{color:'#738178'}}>هنوز پیکی به این سفارش تخصیص داده نشده است.</T>}<Btn secondary title="بازگشت به سفارش‌ها" onPress={()=>setScreen('orders')}/></Card>}
    {screen === 'wallet' && <Card><T s={{fontWeight:'bold'}}>موجودی کیف پول</T><T s={{fontSize:24,fontWeight:'bold',color:'#087447'}}>{money(wallet?.balance)}</T><T s={{color:'#748078',fontSize:11}}>تراکنش‌های اخیر</T>{(wallet?.transactions||[]).map(t=><View key={t.id} style={{flexDirection:'row-reverse',justifyContent:'space-between',paddingVertical:8,borderBottomWidth:1,borderBottomColor:'#edf1ed'}}><View style={{flex:1}}><T>{t.description}</T><T s={{fontSize:10,color:'#829087'}}>{new Date(t.created_at).toLocaleString('fa-IR')}</T></View><T s={{fontWeight:'bold',color:t.direction==='credit'?'#087447':'#a64b3e'}}>{t.direction==='credit'?'+':'−'}{money(t.amount)}</T></View>)}<T s={{fontSize:11,color:'#7b887f'}}>درخواست شارژ از مسیر کیف پول سایت فعال است؛ پرداخت و ثبت تراکنش فقط با تأیید سرور انجام می‌شود.</T></Card>}
    {screen === 'notifications' && <Card><T s={{fontWeight:'bold'}}>اعلان‌های حساب</T><Btn title="فعال‌سازی اعلان روی این گوشی" disabled={busy} onPress={async()=>{setBusy(true);const ok=await registerPushNotifications();setBusy(false);setMessage(ok?'این دستگاه برای دریافت اعلان ثبت شد.':'فعال‌سازی Push هنوز تکمیل نشده است؛ تنظیم EAS Project ID و اعتبارنامه FCM لازم است.')}}/><T s={{fontSize:10,color:'#77857b'}}>اعلان داخل برنامه فعال است؛ Push سیستم‌عامل پس از تنظیم EAS و FCM قابل استفاده می‌شود.</T>{notifications.map(n=><Pressable key={n.id} onPress={()=>readNotification(n)} style={{padding:10,marginBottom:7,borderRadius:12,backgroundColor:n.read_at?'#f7f9f7':'#eaf5ed'}}><T s={{fontWeight:'bold'}}>{n.title}</T><T>{n.body}</T><T s={{fontSize:10,color:'#849187'}}>{new Date(n.created_at).toLocaleString('fa-IR')} · {n.read_at?'خوانده‌شده':'برای خواندن لمس کنید'}</T></Pressable>)}{!notifications.length&&<T>اعلانی ثبت نشده است.</T>}</Card>}
    {screen === 'support' && <>
      {selectedTicket ? <Card><T s={{fontWeight:'bold'}}>{selectedTicket.ticket_code} · {selectedTicket.subject}</T>{ticketMessages.map(m=><View key={m.id} style={{alignSelf:m.sender_type==='customer'?'flex-start':'flex-end',maxWidth:'92%',backgroundColor:m.sender_type==='customer'?'#e8f3ea':'#f0f2f4',padding:10,borderRadius:12,marginVertical:4}}><T>{m.body}</T><T s={{fontSize:9,color:'#839087'}}>{m.sender_type==='customer'?'شما':'پشتیبانی'} · {new Date(m.created_at).toLocaleString('fa-IR')}</T></View>)}<Input placeholder="پاسخ شما…" multiline value={reply} onChangeText={setReply}/><Btn title="ارسال پاسخ" onPress={sendReply} disabled={!reply.trim()||busy}/><Btn secondary title="بازگشت به فهرست تیکت‌ها" onPress={()=>setSelectedTicket(null)}/></Card> : <><Card><T s={{fontWeight:'bold'}}>ثبت تیکت جدید</T><Input placeholder="موضوع درخواست" value={ticketForm.subject} onChangeText={v=>setTicketForm(x=>({...x,subject:v}))}/><Input placeholder="شناسه سفارش (اختیاری)" keyboardType="number-pad" value={ticketForm.orderId} onChangeText={v=>setTicketForm(x=>({...x,orderId:v.replace(/\D/g,'')}))}/><T s={{fontSize:11,color:'#718078'}}>دسته درخواست</T><View style={{flexDirection:'row-reverse',flexWrap:'wrap',gap:7}}>{[['general','عمومی'],['order','سفارش'],['payment','پرداخت'],['delivery','ارسال'],['damaged','شکستگی کالا'],['account','حساب']].map(([key,label])=><Btn key={key} small secondary={ticketForm.category!==key} title={label} onPress={()=>setTicketForm(x=>({...x,category:key}))}/>)}</View><Input placeholder="شرح کامل مشکل" multiline value={ticketForm.message} onChangeText={v=>setTicketForm(x=>({...x,message:v}))}/><Btn title="ثبت تیکت" onPress={createTicket} disabled={!ticketForm.subject.trim()||!ticketForm.message.trim()||busy}/></Card><Card><T s={{fontWeight:'bold'}}>پیگیری تیکت‌ها</T>{tickets.map(t=><Pressable key={t.id} onPress={()=>viewTicket(t)} style={{padding:10,borderRadius:12,backgroundColor:'#f5f8f5',marginBottom:7}}><T s={{fontWeight:'bold'}}>{t.ticket_code} · {t.subject}</T><T s={{fontSize:11,color:'#6d7e72'}}>{t.status} · {new Date(t.updated_at).toLocaleString('fa-IR')}</T><T>{t.last_message||''}</T></Pressable>)}{!tickets.length&&<T>تیکتی ثبت نکرده‌اید.</T>}</Card></>}
    </>}
    {screen === 'security' && <Card><T s={{fontWeight:'bold'}}>دستگاه‌های متصل</T>{sessions.map(s=><View key={s.id} style={{padding:10,backgroundColor:'#f5f8f5',borderRadius:12,marginBottom:7}}><T>{s.device_name||s.platform||'دستگاه'}</T><T s={{fontSize:10,color:'#829087'}}>آخرین فعالیت: {new Date(s.last_seen_at).toLocaleString('fa-IR')}</T><Btn small secondary title="ابطال این نشست" onPress={()=>Alert.alert('ابطال نشست','این دستگاه از حساب خارج شود؟',[{text:'انصراف',style:'cancel'},{text:'ابطال',style:'destructive',onPress:async()=>{try{await api(`/api/customer/sessions/${s.id}`,undefined,{},true,'DELETE');setSessions(rows=>rows.filter(x=>x.id!==s.id));setMessage('نشست انتخاب‌شده باطل شد.');}catch(e){setMessage(e.message);}}}])}/></View>)}<Btn secondary title="خروج از دستگاه‌های دیگر" onPress={async()=>{setBusy(true);try{await api('/api/customer/sessions/revoke-others',{});await loadScreen();setMessage('نشست‌های دیگر باطل شدند.');}catch(e){setMessage(e.message);}finally{setBusy(false);}}}/><Btn secondary title="خروج از حساب این دستگاه" onPress={onLogout}/><T s={{fontSize:11,color:'#7b887f'}}>نشست‌ها و اعتبار توکن در سمت سرور کنترل می‌شوند.</T></Card>}
    {!!message && <Card style={{backgroundColor:'#fff8e8'}}><T>{message}</T></Card>}
  </View>;
}

function DriverHub({ onBack }) {
  const [email,setEmail]=useState('');const [password,setPassword]=useState('');const [token,setToken]=useState('');const [driver,setDriver]=useState(null);const [orders,setOrders]=useState([]);const [message,setMessage]=useState('');const [busy,setBusy]=useState(false);
  const driverApi=async(path,body)=>{const response=await fetch(`${BASE}${path}`,{method:body?'POST':'GET',headers:{Accept:'application/json',...(body?{'Content-Type':'application/json'}:{}),Authorization:`Bearer ${token}`},...(body?{body:JSON.stringify(body)}:{})});const data=await response.json().catch(()=>({}));if(!response.ok)throw new Error(data.error||'درخواست پیک ناموفق بود.');return data;};
  useEffect(()=>{SecureStore.getItemAsync('zomorod.driver.access.v1').then(async saved=>{if(saved){setToken(saved);try{const response=await fetch(`${BASE}/api/v1/driver/orders`,{headers:{Authorization:`Bearer ${saved}`}});const data=await response.json();if(response.ok)setOrders(data.items||[]);else await SecureStore.deleteItemAsync('zomorod.driver.access.v1');}catch(_){}}});},[]);
  useEffect(()=>{
    if(!token || !orders.some(o=>o.delivery_status==='on_route')) return undefined;
    let active=true, subscription=null, lastSent=0;
    (async()=>{
      try {
        const permission=await Location.requestForegroundPermissionsAsync();
        if(permission.status!=='granted'){if(active)setMessage('برای ارسال موقعیت هنگام حرکت، مجوز مکان را فعال کنید.');return;}
        subscription=await Location.watchPositionAsync({accuracy:Location.Accuracy.Balanced,timeInterval:30000,distanceInterval:50},async position=>{
          if(!active || Date.now()-lastSent<25000) return;
          lastSent=Date.now();
          const activeOrder=orders.find(o=>o.delivery_status==='on_route');
          if(!activeOrder) return;
          try { await fetch(`${BASE}/api/v1/driver/location`,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`},body:JSON.stringify({orderId:activeOrder.order_id,lat:position.coords.latitude,lng:position.coords.longitude})}); } catch(_) {}
        });
      } catch(_) { if(active)setMessage('دریافت موقعیت ممکن نشد؛ وضعیت ارسال همچنان قابل ثبت است.'); }
    })();
    return ()=>{active=false;if(subscription)subscription.remove();};
  },[token,orders]);
  const login=async()=>{setBusy(true);setMessage('');try{const response=await fetch(`${BASE}/api/v1/driver/login`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email,password})});const data=await response.json();if(!response.ok)throw new Error(data.error||'ورود ناموفق بود.');setToken(data.accessToken);setDriver(data.driver);await SecureStore.setItemAsync('zomorod.driver.access.v1',data.accessToken);const rows=await fetch(`${BASE}/api/v1/driver/orders`,{headers:{Authorization:`Bearer ${data.accessToken}`}}).then(r=>r.json());setOrders(rows.items||[]);}catch(e){setMessage(e.message);}finally{setBusy(false);}};
  const refresh=async()=>{setBusy(true);try{const r=await driverApi('/api/v1/driver/orders');setOrders(r.items||[]);}catch(e){setMessage(e.message);}finally{setBusy(false);}};
  const update=async(order,status)=>{setBusy(true);setMessage('');try{await driverApi(`/api/v1/driver/orders/${order.order_id}/status`,{status,note:status==='delivered'?'تحویل توسط پیک ثبت شد':''});await refresh();setMessage('وضعیت ارسال ثبت شد.');}catch(e){setMessage(e.message);}finally{setBusy(false);}};
  return <View><View style={{flexDirection:'row-reverse',justifyContent:'space-between',alignItems:'center',marginBottom:10}}><T s={{fontSize:18,fontWeight:'bold'}}>مرکز ارسال پیک</T><Btn small secondary title="بازگشت" onPress={onBack}/></View>
    {!token?<Card><T s={{fontWeight:'bold'}}>ورود امن پیک</T><Input placeholder="ایمیل پیک" autoCapitalize="none" keyboardType="email-address" value={email} onChangeText={setEmail}/><Input placeholder="رمز عبور" secureTextEntry value={password} onChangeText={setPassword}/><Btn title={busy?'در حال ورود…':'ورود به پنل ارسال'} disabled={busy||!email||!password} onPress={login}/></Card>:<><Card><T s={{fontWeight:'bold'}}>{driver?.full_name||'پنل پیک'}</T><Btn secondary title="به‌روزرسانی سفارش‌ها" onPress={refresh}/><Btn secondary title="خروج از پنل پیک" onPress={async()=>{setToken('');setDriver(null);setOrders([]);await SecureStore.deleteItemAsync('zomorod.driver.access.v1');}}/></Card>{orders.map(o=><Card key={o.assignment_id}><T s={{fontWeight:'bold'}}>{o.order_code} · {money(o.total)}</T><T>{o.customer_name} · {o.phone}</T><T>{o.address}</T><T s={{fontSize:11,color:'#6d7d72'}}>وضعیت: {o.delivery_status} · پرداخت: {PAYMENT[o.payment_status]||o.payment_status}</T><Btn secondary title="تماس با مشتری" onPress={()=>Linking.openURL(`tel:${o.phone}`)}/>{o.delivery_status==='assigned'&&<Btn title="تحویل گرفتن مرسوله" onPress={()=>update(o,'picked_up')} disabled={busy}/ >}{o.delivery_status==='picked_up'&&<Btn title="شروع ارسال" onPress={()=>update(o,'on_route')} disabled={busy}/ >}{['assigned','picked_up','on_route'].includes(o.delivery_status)&&<Btn secondary title="ثبت عدم موفقیت در تحویل" onPress={()=>Alert.alert('عدم موفقیت در تحویل','آیا تحویل این سفارش ممکن نشد؟',[{text:'انصراف',style:'cancel'},{text:'ثبت وضعیت',style:'destructive',onPress:()=>update(o,'failed')}])} disabled={busy}/>} {o.delivery_status==='on_route'&&<Btn title="ثبت تحویل نهایی" onPress={()=>update(o,'delivered')} disabled={busy}/>} {o.delivery_status==='failed'&&<Btn title="ثبت بازگشت به انبار" onPress={()=>update(o,'returned')} disabled={busy}/>}</Card>)}{!orders.length&&<Card><T>در حال حاضر سفارشی به شما تخصیص داده نشده است.</T></Card>}</>}
    {!!message&&<Card><T>{message}</T></Card>}
  </View>;
}

function AppContent() {
  const [data, setData] = useState(null);
  const [me, setMe] = useState(null);
  const [tab, setTab] = useState('home');
  const [accountInitialScreen, setAccountInitialScreen] = useState('menu');
  const [cart, setCart] = useState({});
  const [orders, setOrders] = useState([]);
  const [category, setCategory] = useState('');
  const [query, setQuery] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [address, setAddress] = useState('');
  const [savedAddresses, setSavedAddresses] = useState([]);
  const [paymentMethod, setPaymentMethod] = useState('auto');
  const [deliveryInstructions, setDeliveryInstructions] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedProduct, setSelectedProduct] = useState(null);
  const [selectedVariantId, setSelectedVariantId] = useState(null);
  const pendingOrder = useRef(null);
  const mounted = useRef(true);
  const hasCachedData = useRef(false);

  const applyBootstrap = useCallback(async (design, store, mobileConfig) => {
    ui = design || {};
    const next = {
      products: Array.isArray(store?.products) ? store.products : [],
      settings: store?.settings || {},
      mobile: mobileConfig?.app || {},
      revision: Number(design?.revision || 1),
      customerType: store?.customerType || 'retail',
    };
    hasCachedData.current = true;
    if (mounted.current) {
      setData(next);
      setMessage('');
    }
    await AsyncStorage.setItem(CACHE_KEY, JSON.stringify({ design, store, mobileConfig })).catch(() => {});
  }, []);

  const load = useCallback(async (silent = false) => {
    if (!silent && mounted.current) setRefreshing(true);
    try {
      const [design, store, mobileConfig] = await Promise.all([
        api('/api/app/ui'),
        api('/api/v1/store'),
        api('/api/v1/mobile/config'),
      ]);
      await applyBootstrap(design, store, mobileConfig);

      try {
        const customer = await api('/api/v1/customer/me');
        if (mounted.current) setMe(customer);
      } catch (error) {
        if (error.status === 401 && mounted.current) setMe(null);
        else if (error.status !== 401 && mounted.current) setMessage(error.message);
      }

      await registerDevice();
    } catch (error) {
      // A previously downloaded catalogue remains visible when the network is unavailable.
      if (mounted.current) {
        setMessage(hasCachedData.current ? 'اتصال برقرار نشد؛ اطلاعات قبلی نمایش داده می‌شود. برای تلاش مجدد صفحه را تازه‌سازی کنید.' : (error.message || 'ارتباط با سرور برقرار نشد.'));
      }
    } finally {
      if (mounted.current && !silent) setRefreshing(false);
    }
  }, [applyBootstrap]);

  useEffect(() => {
    mounted.current = true;
    (async () => {
      try {
        const cached = await AsyncStorage.getItem(CACHE_KEY);
        if (cached && mounted.current) {
          const parsed = JSON.parse(cached);
          if (parsed?.design && parsed?.store) {
            ui = parsed.design;
            hasCachedData.current = true;
            setData({
              products: Array.isArray(parsed.store.products) ? parsed.store.products : [],
              settings: parsed.store.settings || {},
              mobile: parsed.mobileConfig?.app || {},
              revision: Number(parsed.design.revision || 1),
              customerType: parsed.store.customerType || 'retail',
            });
          }
        }
      } catch (_) {
        // A corrupt local cache is ignored and refreshed from the server.
      }
      await load(false);
    })();

    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') load(true);
    });
    const timer = setInterval(() => {
      if (AppState.currentState === 'active') load(true);
    }, 90000);

    return () => {
      mounted.current = false;
      subscription.remove();
      clearInterval(timer);
    };
  }, [load]);

  useEffect(() => {
    if (tab === 'cart' && me) {
      api('/api/v1/customer/addresses').then(rows=>{const list=Array.isArray(rows)?rows:[];setSavedAddresses(list);const preferred=list.find(x=>x.is_default)||list[0];if(preferred){setAddress(current=>current.trim()?current:preferred.address||'');setCustomerName(current=>current.trim()?current:preferred.recipient_name||me.full_name||'');}}).catch(()=>{});
    }
    if (tab === 'orders' && me) {
      api('/api/v1/customer/orders')
        .then(result => setOrders(Array.isArray(result.items) ? result.items : []))
        .catch(error => {
          if (error.status === 401) setMe(null);
          setMessage(error.message);
        });
    }
  }, [tab, me, data]);

  const updateCart = (id, quantity) => {
    const next = { ...cart };
    if (quantity > 0) next[id] = Math.min(Math.floor(quantity), 100);
    else delete next[id];
    setCart(next);
    AsyncStorage.setItem('cart', JSON.stringify(next)).catch(() => {});
  };

  const completeLogin = async customer => {
    setMe(customer);
    setMessage('');
    await registerDevice();
  };

  const logout = async () => {
    setBusy(true);
    try {
      await api('/api/v1/auth/logout', {});
    } catch (_) {
      // Local credentials must still be cleared if the server session expired.
    }
    await clearTokens();
    setMe(null);
    setOrders([]);
    setBusy(false);
  };

  const products = data?.products || [];
  const mobile = data?.mobile || {};
  const designFeatures = ui?.features || {};
  const mobileFeatures = mobile.features || {};

  useEffect(() => {
    AsyncStorage.getItem('cart').then(value => {
      if (value) setCart(JSON.parse(value));
    }).catch(() => {});
    AsyncStorage.getItem(PENDING_ORDER_KEY).then(value => {
      if (value) {
        const parsed = JSON.parse(value);
        if (parsed && typeof parsed.fingerprint === 'string' && typeof parsed.key === 'string') pendingOrder.current = parsed;
      }
    }).catch(() => {});
  }, []);

  const tabs = useMemo(() => {
    const labels = ui?.tabs || { home: 'خانه', cart: 'سبد خرید', orders: 'سفارش‌ها', account: 'حساب من' };
    return Object.keys(labels).filter(key => {
      if (!TAB_SYMBOLS[key]) return false;
      if (designFeatures[key] === false) return false;
      if (key === 'orders' && mobileFeatures.orderTracking === false) return false;
      if (key === 'account' && mobileFeatures.addressBook === false && mobileFeatures.wallet === false) return false;
      return true;
    });
  }, [ui, designFeatures, mobileFeatures]);

  useEffect(() => {
    if (tabs.length && !tabs.includes(tab)) setTab(tabs[0]);
  }, [tabs, tab]);

  const cartRows = Object.entries(cart).flatMap(([key, rawQuantity]) => {
    const quantity = number(rawQuantity);
    if (quantity <= 0) return [];
    const [idText, variantText] = key.split(':v');
    const product = products.find(item => Number(item.id) === Number(idText));
    if (!product) return [];
    const variant = variantText ? (product.variants || []).find(item => Number(item.id) === Number(variantText)) : null;
    const unitPrice = variant && variant.priceOverride !== null && variant.priceOverride !== undefined
      ? number(variant.priceOverride) : priceForQuantity(product, quantity);
    return [{ ...product, cartKey: key, quantity, variant, unitPrice, displayTitle: variant ? `${product.title} · ${variant.title}` : product.title }];
  });
  const cartCount = cartRows.reduce((total, item) => total + item.quantity, 0);
  const cartTotal = cartRows.reduce((total, item) => total + Math.max(0, item.unitPrice) * item.quantity, 0);
  const categoryValues = [...new Set(products.map(product => String(product.category || '').trim()).filter(Boolean))];
  const searchQuery = query.trim().toLocaleLowerCase('fa-IR');
  const visibleProducts = products.filter(product => {
    const matchesCategory = !category || String(product.category || '') === category;
    const matchesQuery = !searchQuery || `${product.title || ''} ${product.category || ''} ${product.description || ''}`.toLocaleLowerCase('fa-IR').includes(searchQuery);
    return matchesCategory && matchesQuery;
  });

  const placeOrder = async () => {
    if (!cartRows.length || !me || busy) return;
    const payload = {
      customer_name: customerName || me.full_name || '',
      address: address.trim(),
      payment_method: paymentMethod,
      delivery_instructions: deliveryInstructions.trim(),
      items: cartRows.map(item => ({ id: item.id, variant_id: item.variant?.id || null, quantity: item.quantity })),
    };
    const fingerprint = JSON.stringify(payload);
    if (!pendingOrder.current || pendingOrder.current.fingerprint !== fingerprint) {
      pendingOrder.current = { fingerprint, key: makeRequestKey() };
    }
    await AsyncStorage.setItem(PENDING_ORDER_KEY, JSON.stringify(pendingOrder.current));

    setBusy(true);
    setMessage('');
    try {
      const result = await api('/api/v1/orders', payload, { 'Idempotency-Key': pendingOrder.current.key });
      pendingOrder.current = null;
      await AsyncStorage.removeItem(PENDING_ORDER_KEY).catch(() => {});
      setCart({});
      await AsyncStorage.removeItem('cart').catch(() => {});
      setTab('orders');
      if (result.paymentUrl && mobileFeatures.onlinePayment !== false) await Linking.openURL(abs(result.paymentUrl));
      else setMessage(result.message || 'سفارش با موفقیت ثبت شد.');
    } catch (error) {
      setMessage(error.message);
      if (error.status && error.status >= 400 && error.status < 500 && error.status !== 409) {
        pendingOrder.current = null;
        await AsyncStorage.removeItem(PENDING_ORDER_KEY).catch(() => {});
      }
    } finally {
      setBusy(false);
    }
  };

  if (!data) {
    return (
      <SafeAreaView style={{ flex: 1, justifyContent: 'center', padding: 24, backgroundColor: '#f3f7f3' }}>
        <ActivityIndicator size="large" color="#075b35" />
        <T s={{ textAlign: 'center', marginTop: 14, color: '#66756c' }}>در حال دریافت اطلاعات فروشگاه زمرد…</T>
        {!!message && <Card><T>{message}</T><Btn title="تلاش دوباره" onPress={() => load(false)} /></Card>}
      </SafeAreaView>
    );
  }

  const isUpdateRequired = Boolean(mobile.forceUpdate) && olderVersion(app.expo.version, mobile.minimumVersion);
  const isAppBlocked = mobile.enabled === false || mobile.androidEnabled === false || ui?.enabled === false || Boolean(ui?.maintenance) || Boolean(mobile.maintenanceMode) || isUpdateRequired;

  const openExternal = async url => {
    const target = abs(url);
    if (target) await Linking.openURL(target);
  };

  if (isAppBlocked) {
    const text = isUpdateRequired
      ? 'برای ادامه، نسخه جدید اپلیکیشن را نصب کنید.'
      : ui?.maintenance || mobile.announcement || 'اپلیکیشن زمرد در حال حاضر غیرفعال است.';
    return (
      <SafeAreaView style={{ flex: 1, justifyContent: 'center', padding: 24, backgroundColor: ui?.bg || '#f3f7f3' }}>
        <Card>
          <T s={{ fontSize: 19, fontWeight: 'bold' }}>{text}</T>
          {!!mobile.releaseNotes && <T s={{ color: '#66756c' }}>{mobile.releaseNotes}</T>}
          {isUpdateRequired && !!mobile.androidUrl && <Btn title="دریافت نسخه جدید" onPress={() => openExternal(mobile.androidUrl)} />}
          {!!(mobile.supportPhone || ui?.texts?.support) && (
            <Btn secondary title="تماس با پشتیبانی" onPress={() => Linking.openURL(`tel:${mobile.supportPhone || ui.texts.support}`)} />
          )}
        </Card>
      </SafeAreaView>
    );
  }

  const productDisplay = ui?.productDisplay || {};
  const imageRatio = ui?.imageRatio === 'portrait' ? 0.82 : ui?.imageRatio === 'landscape' ? 1.65 : 1;
  const openProductDetails = product => {
    setSelectedProduct(product);
    setSelectedVariantId(product?.variants?.length ? Number(product.variants[0].id) : null);
  };
  const selectedVariant = selectedProduct?.variants?.find(item => Number(item.id) === Number(selectedVariantId)) || null;
  const selectedUnitPrice = selectedVariant && selectedVariant.priceOverride !== null && selectedVariant.priceOverride !== undefined
    ? number(selectedVariant.priceOverride) : priceForQuantity(selectedProduct, 1);
  const selectedStock = selectedVariant ? number(selectedVariant.stock) : number(selectedProduct?.stock);
  const selectedCartKey = selectedProduct ? (selectedVariant ? `${selectedProduct.id}:v${selectedVariant.id}` : String(selectedProduct.id)) : '';

  const productCard = product => {
    const hasVariants = Array.isArray(product.variants) && product.variants.length > 0;
    const canBuy = hasVariants ? product.variants.some(v => number(v.stock) > 0 && (v.priceOverride == null ? number(product.price) > 0 : number(v.priceOverride) > 0)) : number(product.price) > 0 && number(product.stock) > 0;
    return (
      <Card key={product.id} style={{ width: ui?.columns === 1 ? '100%' : '48.5%', padding: 10 }}>
        {productDisplay.showImages !== false && !!abs(product.image) && (
          <Pressable onPress={() => openProductDetails(product)}>
            <Image source={{ uri: abs(product.image) }} style={{ width: '100%', aspectRatio: imageRatio, borderRadius: Math.max(8, number(ui?.radius) - 5), backgroundColor: '#f2f5f2' }} resizeMode="cover" />
          </Pressable>
        )}
        {productDisplay.showBadge !== false && !!product.badge && (
          <View style={{ alignSelf: 'flex-start', backgroundColor: ui?.accent || '#e0a526', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 8 }}>
            <T s={{ fontSize: 10, fontWeight: 'bold' }}>{product.badge}</T>
          </View>
        )}
        <T s={{ fontWeight: 'bold', fontSize: 14 }} numberOfLines={2}>{product.title}</T>
        {productDisplay.showDescription === true && !!product.description && (
          <T s={{ color: '#748078', fontSize: 11 }} numberOfLines={2}>{product.description}</T>
        )}
        <View style={{ flexDirection: 'row-reverse', alignItems: 'center', flexWrap: 'wrap', gap: 5 }}>
          <T s={{ color: canBuy || number(product.price) > 0 ? (ui?.primary || '#075b35') : '#8a7760', fontWeight: 'bold', fontSize: 13 }}>
            {number(product.price) > 0 ? money(priceForQuantity(product, 1)) : (ui?.texts?.inquiry || 'استعلام قیمت')}
          </T>
          {productDisplay.showOldPrice !== false && number(product.old_price) > number(product.price) && (
            <T s={{ color: '#95a098', fontSize: 10, textDecorationLine: 'line-through' }}>{money(product.old_price)}</T>
          )}
        </View>
        {productDisplay.showUnit !== false && !!product.unit && <T s={{ color: '#7b887f', fontSize: 10 }}>{product.unit}</T>}
        {productDisplay.showStock === true && (
          <T s={{ color: number(product.stock) > 0 ? '#668271' : '#b64d45', fontSize: 10 }}>
            {number(product.stock) > 0 ? `${ui?.texts?.inStock || 'موجود'} · ${faNumber(product.stock)}` : (ui?.texts?.outOfStock || 'ناموجود')}
          </T>
        )}
        <View style={{ flexDirection: 'row-reverse', gap: 6 }}>
          <View style={{ flex: 1 }}>
            <Btn small title={canBuy ? (ui?.texts?.add || 'افزودن به سبد') : (ui?.texts?.inquiry || 'استعلام قیمت')} disabled={!canBuy} onPress={() => hasVariants ? openProductDetails(product) : updateCart(String(product.id), (cart[String(product.id)] || 0) + 1)} />
          </View>
          {designFeatures.productDetails !== false && (
            <Btn small secondary title={ui?.texts?.details || 'جزئیات'} onPress={() => openProductDetails(product)} style={{ minWidth: 64 }} />
          )}
        </View>
      </Card>
    );
  };

  const renderSection = (section, index) => {
    if (!section || section.on === false) return null;
    const title = section.title
      ? <T s={{ fontSize: 17, fontWeight: 'bold', marginBottom: 8 }}>{section.title}</T>
      : null;

    if (section.type === 'banner') {
      return (
        <ImageBackground
          key={`section-${index}`}
          source={abs(ui?.banner?.image) ? { uri: abs(ui.banner.image) } : undefined}
          imageStyle={{ borderRadius: ui?.radius || 18 }}
          style={{ backgroundColor: ui?.primary || '#075b35', borderRadius: ui?.radius || 18, padding: 22, marginBottom: 12, minHeight: 150, justifyContent: 'center', overflow: 'hidden' }}
        >
          <View style={{ backgroundColor: abs(ui?.banner?.image) ? '#0005' : 'transparent', borderRadius: 12, padding: 5 }}>
            <T s={{ color: '#fff', fontSize: 21, fontWeight: 'bold' }}>{ui?.banner?.title}</T>
            <T s={{ color: '#fff', fontSize: 13 }}>{ui?.banner?.text}</T>
          </View>
        </ImageBackground>
      );
    }

    if (section.type === 'categories' && designFeatures.categories !== false) {
      return (
        <View key={`section-${index}`} style={{ marginBottom: 12 }}>
          {title}
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ flexDirection: 'row-reverse', gap: 8, paddingVertical: 2 }}>
            <Btn small secondary title={ui?.texts?.allCategories || 'همه محصولات'} disabled={!category} onPress={() => setCategory('')} />
            {categoryValues.map(value => (
              <Btn key={value} small secondary={category !== value} title={value} disabled={value === category} onPress={() => setCategory(value)} />
            ))}
          </ScrollView>
        </View>
      );
    }

    if (section.type === 'products') {
      let list = section.category
        ? products.filter(product => {
          const matchesCategory = String(product.category || '') === section.category;
          const haystack = `${product.title || ''} ${product.category || ''} ${product.description || ''}`.toLocaleLowerCase('fa-IR');
          return matchesCategory && (!searchQuery || haystack.includes(searchQuery));
        })
        : visibleProducts;
      if (section.sort === 'newest') list = [...list].sort((a, b) => number(b.id) - number(a.id));
      if (section.sort === 'price_low') list = [...list].sort((a, b) => number(a.price) - number(b.price));
      if (section.sort === 'price_high') list = [...list].sort((a, b) => number(b.price) - number(a.price));
      if (section.sort === 'title') list = [...list].sort((a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'fa'));
      if (productDisplay.showOutOfStock === false) list = list.filter(product => number(product.stock) > 0);
      list = list.slice(0, Math.max(1, Math.min(50, number(section.limit) || 24)));
      return (
        <View key={`section-${index}`} style={{ marginBottom: 12 }}>
          {title}
          {!!section.text && <T s={{ color: '#748078', fontSize: 12, marginBottom: 5 }}>{section.text}</T>}
          {!((ui?.sections || []).slice(0, index).some(item => item?.type === 'products' && item.on !== false)) && designFeatures.search !== false && (
            <Input placeholder={ui?.texts?.search || 'جست‌وجوی محصول یا دسته‌بندی…'} value={query} onChangeText={setQuery} returnKeyType="search" />
          )}
          <View style={{ flexDirection: 'row-reverse', flexWrap: 'wrap', justifyContent: 'space-between', marginTop: 8 }}>
            {list.map(productCard)}
          </View>
          {!list.length && <Card><T s={{ textAlign: 'center', color: '#78867d' }}>محصولی برای نمایش پیدا نشد.</T></Card>}
        </View>
      );
    }

    if (section.type === 'image') {
      return abs(section.text) ? (
        <View key={`section-${index}`} style={{ marginBottom: 12 }}>
          {title}
          <Image source={{ uri: abs(section.text) }} style={{ width: '100%', aspectRatio: 2.2, borderRadius: ui?.radius || 18, backgroundColor: '#edf2ee' }} resizeMode="cover" />
        </View>
      ) : null;
    }

    if (section.type === 'text') {
      return (
        <Card key={`section-${index}`}>
          {title}
          <T s={{ color: '#526257' }}>{section.text}</T>
        </Card>
      );
    }

    return null;
  };

  const login = <Login onDone={completeLogin} />;
  let body;

  if (tab === 'home') {
    body = (
      <>
        {!!ui?.announcement && <Card style={{ backgroundColor: ui.accent || '#e0a526' }}><T s={{ fontWeight: 'medium' }}>{ui.announcement}</T></Card>}
        {(ui?.sections || []).map(renderSection)}
      </>
    );
  } else if (tab === 'cart') {
    body = !cartRows.length ? (
      <Card>
        <T s={{ fontSize: 17, fontWeight: 'bold' }}>{ui?.texts?.empty || 'سبد خرید شما خالی است.'}</T>
        <Btn title={ui?.texts?.continueShopping || 'ادامه خرید'} onPress={() => setTab('home')} />
      </Card>
    ) : (
      <>
        {cartRows.map(item => (
          <Card key={item.cartKey}>
            <View style={{ flexDirection: 'row-reverse', gap: 10, alignItems: 'center' }}>
              {!!abs(item.image) && <Image source={{ uri: abs(item.image) }} style={{ width: 76, height: 76, borderRadius: 12, backgroundColor: '#f0f4f0' }} resizeMode="cover" />}
              <View style={{ flex: 1, gap: 4 }}>
                <T s={{ fontWeight: 'bold' }}>{item.displayTitle}</T>
                <T s={{ color: ui?.primary || '#075b35', fontWeight: 'bold' }}>{money(item.unitPrice * item.quantity)}</T>
                <T s={{ color: '#7b887f', fontSize: 11 }}>{ui?.texts?.quantity || 'تعداد'}: {faNumber(item.quantity)} {item.variant?.unitLabel || item.unit || ''}</T>
              </View>
            </View>
            <View style={{ flexDirection: 'row-reverse', gap: 8 }}>
              <View style={{ flex: 1 }}><Btn small title="افزودن یکی" onPress={() => updateCart(item.cartKey, item.quantity + 1)} /></View>
              <View style={{ flex: 1 }}><Btn small secondary title="کم کردن یکی" onPress={() => updateCart(item.cartKey, item.quantity - 1)} /></View>
            </View>
          </Card>
        ))}
        <Card>
          <View style={{ flexDirection: 'row-reverse', justifyContent: 'space-between', alignItems: 'center' }}>
            <T s={{ color: '#66756c' }}>{ui?.texts?.cartTotal || 'جمع سبد خرید'}</T>
            <T s={{ color: ui?.primary || '#075b35', fontWeight: 'bold', fontSize: 17 }}>{money(cartTotal)}</T>
          </View>
          {!me ? login : (
            <>
              <T s={{fontWeight:'bold'}}>نشانی تحویل</T>
              {savedAddresses.map(item=><Pressable key={item.id} onPress={()=>{setAddress(item.address||'');setCustomerName(item.recipient_name||me.full_name||'');}} style={{padding:11,borderRadius:12,borderWidth:1,borderColor:address===item.address?'#087447':'#e0e8e2',backgroundColor:address===item.address?'#edf6ef':'#fff',marginBottom:7}}><T s={{fontWeight:'bold'}}>{item.title}{item.is_default?' · پیش‌فرض':''}</T><T s={{fontSize:12,color:'#66756c'}}>{item.city} · {item.address}</T></Pressable>)}
              <Input placeholder={ui?.texts?.recipientName || "نام گیرنده"} value={customerName || me.full_name || ''} onChangeText={setCustomerName} />
              <Input placeholder={ui?.texts?.deliveryAddress || "نشانی کامل محل تحویل"} multiline value={address} onChangeText={setAddress} style={{ minHeight: 76, textAlignVertical: 'top' }} />
              <Input placeholder="توضیحات تحویل؛ پلاک، واحد یا نکته برای پیک" multiline value={deliveryInstructions} onChangeText={setDeliveryInstructions} style={{ minHeight: 58, textAlignVertical: 'top' }} />
              <T s={{fontWeight:'bold'}}>روش پرداخت</T>
              {[['auto','پیشنهادی / خودکار'],['gateway','درگاه آنلاین'],['wallet','کیف پول'],['card_transfer','کارت‌به‌کارت']].map(([key,label])=><Pressable key={key} onPress={()=>setPaymentMethod(key)} style={{flexDirection:'row-reverse',alignItems:'center',gap:8,padding:10,borderRadius:11,borderWidth:1,borderColor:paymentMethod===key?'#087447':'#e2e9e3',backgroundColor:paymentMethod===key?'#edf6ef':'#fff'}}><View style={{width:17,height:17,borderRadius:9,borderWidth:2,borderColor:paymentMethod===key?'#087447':'#98a59b',backgroundColor:paymentMethod===key?'#087447':'transparent'}}/><T>{label}</T></Pressable>)}
              <T s={{ fontSize: 11, color: '#758178' }}>مبلغ نهایی، هزینه ارسال و امکان استفاده از روش پرداخت انتخابی در سرور اعتبارسنجی می‌شود. کیف پول در صورت ناکافی بودن موجودی خطا می‌دهد.</T>
              <Btn title={busy ? 'در حال ثبت سفارش…' : ui?.texts?.checkout || 'ثبت سفارش و ادامه پرداخت'} onPress={placeOrder} disabled={busy || !address.trim() || !(customerName.trim() || me.full_name)} />
            </>
          )}
        </Card>
      </>
    );
  } else if (tab === 'orders') {
    body = !me ? login : !orders.length ? (
      <Card>
        <T s={{ fontWeight: 'bold', fontSize: 16 }}>هنوز سفارشی ثبت نکرده‌اید.</T>
        <Btn title={ui?.texts?.continueShopping || 'مشاهده محصولات'} onPress={() => setTab('home')} />
      </Card>
    ) : orders.map(order => (
      <Card key={order.id}>
        <View style={{ flexDirection: 'row-reverse', justifyContent: 'space-between', gap: 8 }}>
          <T s={{ fontWeight: 'bold' }}>{order.order_code}</T>
          <T s={{ color: ui?.primary || '#075b35', fontWeight: 'bold' }}>{money(order.total)}</T>
        </View>
        <T s={{ color: '#66756c', fontSize: 12 }}>{ui?.texts?.orderStatus || 'وضعیت سفارش'}: {STATUS[order.status] || order.status}</T>
        <T s={{ color: '#66756c', fontSize: 12 }}>{ui?.texts?.paymentStatus || 'وضعیت پرداخت'}: {PAYMENT[order.payment_status] || order.payment_status}</T>
        <Btn small secondary title="پیگیری و فاکتور PDF" onPress={() => { setAccountInitialScreen('orders'); setTab('account'); }} />
      </Card>
    ));
  } else {
    body = !me ? login : <NativeAccount key={accountInitialScreen} me={me} orders={orders} onLogout={logout} mobile={mobile} initialScreen={accountInitialScreen} />;
  }

  const labels = ui?.tabs || {};
  const pagePadding = Math.max(8, Math.min(28, number(ui?.pagePadding) || 16));

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: ui?.bg || '#f3f7f3' }}>
      <StatusBar barStyle="light-content" backgroundColor={ui?.primary || '#075b35'} />
      <View style={{ flexDirection: 'row-reverse', alignItems: 'center', gap: 10, padding: 13, backgroundColor: ui?.primary || '#075b35' }}>
        {!!abs(ui?.logo) && <Image source={{ uri: abs(ui.logo) }} style={{ width: 42, height: 42, borderRadius: 12, backgroundColor: '#fff' }} resizeMode="contain" />}
        <View style={{ flex: 1 }}>
          <T s={{ color: '#fff', fontWeight: 'bold', fontSize: 17 }}>{ui?.name || 'زمرد'}</T>
          <T s={{ color: '#e9f3ec', fontSize: 10 }}>{ui?.texts?.subtitle || 'فروشگاه آنلاین زمرد'}</T>
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel="تازه‌سازی اطلاعات" onPress={() => load(false)} style={{ padding: 8 }}>
          <SymbolView name={{ ios: 'arrow.clockwise', android: 'refresh', web: 'refresh' }} size={22} tintColor="#fff" />
        </Pressable>
      </View>

      <ScrollView
        contentContainerStyle={{ padding: pagePadding, paddingBottom: 24 }}
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => load(false)} tintColor={ui?.primary || '#075b35'} colors={[ui?.primary || '#075b35']} />}
      >
        {body}
        {!!message && (
          <Card style={{ borderColor: '#ecd6b8', borderWidth: 1 }}>
            <T s={{ color: '#8b6638', fontSize: 12 }}>{message}</T>
          </Card>
        )}
      </ScrollView>

      <View style={{ flexDirection: 'row-reverse', backgroundColor: '#fff', borderTopWidth: 1, borderTopColor: '#e2e9e3', paddingHorizontal: 5, paddingTop: 7, paddingBottom: 7 }}>
        {tabs.map(key => {
          const selected = tab === key;
          const tint = selected ? (ui?.primary || '#075b35') : '#87948a';
          return (
            <Pressable
              key={key}
              accessibilityRole="tab"
              accessibilityLabel={labels[key] || key}
              accessibilityState={{ selected }}
              onPress={() => { if (key === 'account') setAccountInitialScreen('menu'); setTab(key); setMessage(''); }}
              style={({ pressed }) => ({ flex: 1, minWidth: 0, alignItems: 'center', justifyContent: 'center', opacity: pressed ? 0.72 : 1 })}
            >
              <View style={{ width: 58, height: 32, alignItems: 'center', justifyContent: 'center', borderRadius: 18, backgroundColor: selected ? `${ui?.primary || '#075b35'}14` : 'transparent', marginBottom: 3 }}>
                <SymbolView name={TAB_SYMBOLS[key]} size={22} tintColor={tint} />
                {key === 'cart' && cartCount > 0 && (
                  <View style={{ position: 'absolute', top: -3, right: 1, minWidth: 18, height: 18, paddingHorizontal: 3, borderRadius: 9, backgroundColor: '#c94039', borderWidth: 2, borderColor: '#fff', alignItems: 'center', justifyContent: 'center' }}>
                    <Text style={{ color: '#fff', fontSize: 9, fontFamily: FONT.bold }}>{cartCount > 99 ? '۹۹+' : faNumber(cartCount)}</Text>
                  </View>
                )}
              </View>
              <T s={{ textAlign: 'center', fontSize: 10, color: tint, fontWeight: selected ? 'bold' : 'medium' }} numberOfLines={1}>{labels[key]}</T>
            </Pressable>
          );
        })}
      </View>

      <Modal visible={!!selectedProduct} transparent animationType="slide" onRequestClose={() => setSelectedProduct(null)}>
        <View style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: '#0007' }}>
          <View style={{ backgroundColor: ui?.bg || '#f3f7f3', borderTopLeftRadius: 24, borderTopRightRadius: 24, padding: 16, maxHeight: '88%' }}>
            <View style={{ flexDirection: 'row-reverse', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
              <T s={{ fontSize: 17, fontWeight: 'bold', flex: 1 }}>{selectedProduct?.title || ''}</T>
              <Pressable onPress={() => setSelectedProduct(null)} style={{ padding: 8 }}><T s={{ fontWeight: 'bold', fontSize: 18 }}>×</T></Pressable>
            </View>
            <ScrollView>
              {!!abs(selectedProduct?.image) && <Image source={{ uri: abs(selectedProduct.image) }} style={{ width: '100%', aspectRatio: imageRatio, borderRadius: 16, backgroundColor: '#e9efea' }} resizeMode="cover" />}
              {!!selectedProduct?.badge && <T s={{ color: ui?.primary, fontWeight: 'bold', marginTop: 8 }}>{selectedProduct.badge}</T>}
              <T s={{ fontSize: 17, fontWeight: 'bold', color: ui?.primary || '#075b35', marginTop: 8 }}>{selectedUnitPrice > 0 ? money(selectedUnitPrice) : ui?.texts?.inquiry || 'استعلام قیمت'}</T>
              {!!selectedProduct?.unit && <T s={{ color: '#718077' }}>{selectedProduct.unit}</T>}
              {!!selectedProduct?.description && <T s={{ marginTop: 10, color: '#526257' }}>{selectedProduct.description}</T>}
              {!!selectedProduct?.variants?.length && <View style={{ marginTop: 14 }}>
                <T s={{ fontWeight: 'bold', marginBottom: 8 }}>انتخاب گرید و بسته‌بندی</T>
                {selectedProduct.variants.map(variant => {
                  const chosen = Number(selectedVariantId) === Number(variant.id);
                  return <Pressable key={variant.id} onPress={() => setSelectedVariantId(Number(variant.id))} style={{ flexDirection: 'row-reverse', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: 12, borderRadius: 13, borderWidth: 1, borderColor: chosen ? (ui?.primary || '#087447') : '#dfe8e1', backgroundColor: chosen ? '#eaf5ed' : '#fff', marginBottom: 7 }}>
                    <View style={{ flex: 1 }}><T s={{ fontWeight: 'bold' }}>{variant.title}</T><T s={{ fontSize: 11, color: '#718078' }}>{variant.grade || 'بدون گرید'} · {faNumber(variant.packSize)} {variant.unitLabel || 'عدد'} · موجودی {faNumber(variant.stock)}</T></View>
                    <T s={{ fontWeight: 'bold', color: ui?.primary || '#075b35' }}>{variant.priceOverride != null ? money(variant.priceOverride) : money(selectedProduct.price)}</T>
                  </Pressable>;
                })}
              </View>}
              <View style={{ marginTop: 14, marginBottom: 8 }}>
                <Btn title={selectedUnitPrice > 0 && selectedStock > 0 ? (ui?.texts?.add || 'افزودن به سبد') : (ui?.texts?.outOfStock || 'در حال حاضر قابل سفارش نیست')} disabled={selectedUnitPrice <= 0 || selectedStock <= 0} onPress={() => { updateCart(selectedCartKey, (cart[selectedCartKey] || 0) + 1); setSelectedProduct(null); }} />
              </View>
            </ScrollView>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

export default function App() {
  const [fontsLoaded, fontError] = useFonts({
    VazirmatnRegular: require('vazirmatn/fonts/ttf/Vazirmatn-Regular.ttf'),
    VazirmatnMedium: require('vazirmatn/fonts/ttf/Vazirmatn-Medium.ttf'),
    VazirmatnBold: require('vazirmatn/fonts/ttf/Vazirmatn-Bold.ttf'),
  });

  fontReady = fontsLoaded;

  if (!fontsLoaded && !fontError) {
    return (
      <SafeAreaProvider>
        <SafeAreaView style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: '#f3f7f3' }}>
          <ActivityIndicator size="large" color="#075b35" />
          <Text style={{ marginTop: 12, color: '#53645a' }}>در حال آماده‌سازی فونت فارسی…</Text>
        </SafeAreaView>
      </SafeAreaProvider>
    );
  }

  return <SafeAreaProvider><AppContent /></SafeAreaProvider>;
}
