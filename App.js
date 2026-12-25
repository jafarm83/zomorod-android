import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  I18nManager,
  Image,
  ImageBackground,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import app from './app.json';
import { SymbolView } from 'expo-symbols';

const BASE = String(app.expo.extra?.apiBaseUrl || 'https://zomorodegg.com').replace(/\/$/, '');
const ACCESS_KEY = 'zomorod.auth.access.v1';
const REFRESH_KEY = 'zomorod.auth.refresh.v1';
const INSTALLATION_KEY = 'zomorod.installation.id.v1';
const PENDING_ORDER_KEY = 'zomorod.pending.order.v1';
I18nManager.allowRTL(true);
I18nManager.forceRTL(false);

let tokenCache = null;
let tokenLoadPromise = null;
let refreshPromise = null;
let installationIdPromise = null;
let ui;

const abs = value => {
  if (!value) return null;
  const text = String(value);
  if (/^https:\/\//i.test(text)) return text;
  if (text.startsWith('/') && !text.startsWith('//')) return BASE + text;
  return null;
};
const money = value => `${Number(value || 0).toLocaleString('fa-IR')} تومان`;
const STATUS = {
  new: 'ثبت شده',
  processing: 'در حال آماده‌سازی',
  packed: 'بسته‌بندی شده',
  shipped: 'ارسال شده',
  delivered: 'تحویل شده',
  cancelled: 'لغو شده',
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

async function api(path, body, extraHeaders = {}, mayRefresh = true) {
  const current = await getTokens();
  const headers = { Accept: 'application/json', ...extraHeaders };
  const options = { method: body === undefined ? 'GET' : 'POST', headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  if (current.access) headers.Authorization = `Bearer ${current.access}`;

  const response = await fetch(`${BASE}${path}`, options);
  if (response.status === 401 && mayRefresh && current.refresh && path !== '/api/v1/auth/refresh') {
    await refreshTokens();
    return api(path, body, extraHeaders, false);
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
    // Device registration is telemetry only and must not block shopping.
  }
}

const T = ({ s, ...props }) => (
  <Text {...props} style={[{ textAlign: 'right', color: '#1d3427', writingDirection: 'rtl' }, s]} />
);
const Card = ({ children, style }) => (
  <View style={[{ backgroundColor: '#fff', padding: 12, borderRadius: ui?.radius || 16, marginBottom: 10, gap: 6 }, style]}>
    {children}
  </View>
);
const Btn = ({ title, onPress, disabled }) => (
  <Pressable
    accessibilityRole="button"
    onPress={onPress}
    disabled={disabled}
    style={{ backgroundColor: ui?.primary || '#075b35', opacity: disabled ? 0.4 : 1, padding: 11, borderRadius: ui?.radius || 16 }}
  >
    <T s={{ color: '#fff', textAlign: 'center', fontWeight: '600' }}>{title}</T>
  </Pressable>
);
const Input = props => (
  <TextInput
    placeholderTextColor="#8a9a8f"
    {...props}
    style={[{ borderWidth: 1, borderColor: '#cdd9cf', borderRadius: 10, padding: 10, textAlign: 'right', writingDirection: 'rtl' }, props.style]}
  />
);

const TAB_SYMBOLS = {
  home: { ios: 'house.fill', android: 'home', web: 'home' },
  cart: { ios: 'cart.fill', android: 'shopping_cart', web: 'shopping_cart' },
  orders: { ios: 'shippingbox.fill', android: 'receipt_long', web: 'receipt_long' },
  account: { ios: 'person.crop.circle.fill', android: 'account_circle', web: 'account_circle' },
};

const TAB_LABELS = {
  home: 'Ø®Ø§Ù†Ù‡',
  cart: 'Ø³Ø¨Ø¯ Ø®Ø±ÛŒØ¯',
  orders: 'Ø³ÙØ§Ø±Ø´',
  account: 'Ø­Ø³Ø§Ø¨ Ù…Ù†',
};

function getTabKind(key) {
  const value = String(key || '').toLowerCase();
  if (value === 'home' || value.includes('home') || value.includes('Ø®Ø§Ù†Ù‡')) return 'home';
  if (value === 'cart' || value.includes('cart') || value.includes('basket') || value.includes('Ø³Ø¨Ø¯')) return 'cart';
  if (value === 'orders' || value.includes('order') || value.includes('Ø³ÙØ§Ø±Ø´')) return 'orders';
  return 'account';
}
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
        setMessage(result.message || 'کد تأیید ارسال شد.');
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
      <Input placeholder="شماره موبایل ۰۹۱۲۳۴۵۶۷۸۹" keyboardType="phone-pad" autoComplete="tel" value={phone} onChangeText={setPhone} />
      {sent && <Input placeholder="کد ۶ رقمی پیامک‌شده" keyboardType="number-pad" value={code} onChangeText={setCode} maxLength={6} />}
      <Btn title={busy ? 'لطفاً صبر کنید…' : sent ? 'تأیید و ورود' : 'دریافت کد ورود'} onPress={submit} disabled={busy || (!phone.trim()) || (sent && code.trim().length !== 6)} />
      {!!message && <T>{message}</T>}
    </Card>
  );
}

function Main() {
  const [data, setData] = useState(null);
  const [me, setMe] = useState(null);
  const [tab, setTab] = useState('home');
  const [cart, setCart] = useState({});
  const [orders, setOrders] = useState([]);
  const [category, setCategory] = useState('');
  const [query, setQuery] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [address, setAddress] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const pendingOrder = useRef(null);

  const load = async () => {
    try {
      const [design, store, mobileConfig] = await Promise.all([
        api('/api/app/ui'),
        api('/api/v1/store'),
        api('/api/v1/mobile/config'),
      ]);
      ui = design;
      setData({ products: store.products || [], mobile: mobileConfig.app || {} });
      try {
        const customer = await api('/api/v1/customer/me');
        setMe(customer);
      } catch (error) {
        if (error.status === 401) setMe(null);
        else setMessage(error.message);
      }
      await AsyncStorage.getItem('cart').then(value => {
        if (value) setCart(JSON.parse(value));
      }).catch(() => {});
      await AsyncStorage.getItem(PENDING_ORDER_KEY).then(value => {
        if (value) {
          const parsed = JSON.parse(value);
          if (parsed && typeof parsed.fingerprint === 'string' && typeof parsed.key === 'string') pendingOrder.current = parsed;
        }
      }).catch(() => {});
      await registerDevice();
    } catch (error) {
      setMessage(error.message || 'ارتباط با سرور برقرار نشد.');
    }
  };

  useEffect(() => {
    load();
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') load();
    });
    return () => subscription.remove();
  }, []);

  useEffect(() => {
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
    if (quantity > 0) next[id] = Math.min(quantity, 100);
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
      // Local credentials must still be removed if the server session already expired.
    }
    await clearTokens();
    setMe(null);
    setOrders([]);
    setBusy(false);
  };

  if (!data) {
    return (
      <View style={{ flex: 1, justifyContent: 'center', padding: 24, gap: 12 }}>
        {message ? <><T>{message}</T><Pressable onPress={load}><T s={{ color: '#075b35', fontWeight: 'bold' }}>تلاش دوباره</T></Pressable></> : <ActivityIndicator size="large" color="#075b35" />}
      </View>
    );
  }

  const { products, mobile } = data;
  const isUpdateRequired = Boolean(mobile.forceUpdate) && olderVersion(app.expo.version, mobile.minimumVersion);
  const isAppBlocked = !mobile.enabled || !mobile.androidEnabled || !ui.enabled || Boolean(ui.maintenance) || Boolean(mobile.maintenanceMode) || isUpdateRequired;

  if (isAppBlocked) {
    const text = isUpdateRequired
      ? 'برای ادامه، نسخه جدید اپلیکیشن را نصب کنید.'
      : ui.maintenance || mobile.announcement || 'اپلیکیشن زمرد در حال حاضر غیرفعال است.';
    return (
      <SafeAreaView style={{ flex: 1, justifyContent: 'center', padding: 24, backgroundColor: ui.bg || '#f3f7f3' }}>
        <Card>
          <T s={{ fontSize: 17, fontWeight: 'bold' }}>{text}</T>
          {isUpdateRequired && !!mobile.androidUrl && <Btn title="دریافت نسخه جدید" onPress={() => Linking.openURL(abs(mobile.androidUrl))} />}
        </Card>
      </SafeAreaView>
    );
  }

  const rows = products.filter(product => cart[product.id]);
  const cartCount = rows.reduce(
    (total, product) => total + Math.max(0, Number(cart[product.id]) || 0),
    0,
  );
  const visibleProducts = products.filter(product =>
    (!category || product.category === category) && String(product.title || '').toLowerCase().includes(query.toLowerCase()),
  );

  const placeOrder = async () => {
    if (!rows.length || !me || busy) return;
    const payload = {
      customer_name: customerName || me.full_name || '',
      address: address.trim(),
      items: rows.map(product => ({ id: product.id, quantity: cart[product.id] })),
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
      if (result.paymentUrl) await Linking.openURL(abs(result.paymentUrl));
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

  const renderSection = (section, index) => {
    const title = section.title
      ? <T s={{ fontSize: 17, fontWeight: 'bold', marginBottom: 6 }}>{section.title}</T>
      : null;
    if (section.type === 'banner') {
      return (
        <ImageBackground
          key={index}
          source={abs(ui.banner.image) ? { uri: abs(ui.banner.image) } : undefined}
          imageStyle={{ borderRadius: ui.radius }}
          style={{ backgroundColor: ui.primary, borderRadius: ui.radius, padding: 24, marginBottom: 12 }}
        >
          <T s={{ color: '#fff', fontSize: 20, fontWeight: 'bold' }}>{ui.banner.title}</T>
          <T s={{ color: '#fff' }}>{ui.banner.text}</T>
        </ImageBackground>
      );
    }
    if (section.type === 'categories') {
      return (
        <View key={index} style={{ marginBottom: 10 }}>
          {title}
          <ScrollView horizontal contentContainerStyle={{ flexDirection: 'row-reverse', gap: 8 }}>
            {['', ...new Set(products.map(product => product.category).filter(Boolean))].map(value => (
              <Btn key={value || 'all'} title={value || 'همه'} disabled={value === category} onPress={() => setCategory(value)} />
            ))}
          </ScrollView>
        </View>
      );
    }
    if (section.type === 'products') {
      return (
        <View key={index}>
          {title}
          {ui.features.search && <Input placeholder="جست‌وجوی محصول" value={query} onChangeText={setQuery} />}
          <View style={{ flexDirection: 'row-reverse', flexWrap: 'wrap', justifyContent: 'space-between', marginTop: 8 }}>
            {visibleProducts.map(product => {
              const canBuy = Number(product.price) > 0 && Number(product.stock) > 0;
              return (
                <Card key={product.id} style={{ width: ui.columns === 1 ? '100%' : '48.5%' }}>
                  {!!abs(product.image) && <Image source={{ uri: abs(product.image) }} style={{ width: '100%', aspectRatio: 1, borderRadius: ui.radius }} resizeMode="cover" />}
                  <T s={{ fontWeight: 'bold' }}>{product.title}</T>
                  <T>{canBuy || Number(product.price) > 0 ? money(product.price) : 'استعلام قیمت'}</T>
                  <T s={{ color: '#68786e', fontSize: 12 }}>{product.unit}</T>
                  <Btn title={ui.texts.add} disabled={!canBuy} onPress={() => updateCart(product.id, (cart[product.id] || 0) + 1)} />
                </Card>
              );
            })}
          </View>
        </View>
      );
    }
    if (section.type === 'image') {
      return abs(section.text) ? (
        <View key={index} style={{ marginBottom: 10 }}>
          {title}
          <Image source={{ uri: abs(section.text) }} style={{ width: '100%', aspectRatio: 2, borderRadius: ui.radius }} resizeMode="cover" />
        </View>
      ) : null;
    }
    return <Card key={index}>{title}<T>{section.text}</T></Card>;
  };

  const login = <Login onDone={completeLogin} />;
  let body;
  if (tab === 'home') {
    body = <>
      {!!ui.announcement && <Card style={{ backgroundColor: ui.accent }}><T>{ui.announcement}</T></Card>}
      {ui.sections.filter(section => section.on).map(renderSection)}
    </>;
  } else if (tab === 'cart') {
    body = !rows.length ? <T>{ui.texts.empty}</T> : <>
      {rows.map(product => (
        <Card key={product.id}>
          <T s={{ fontWeight: 'bold' }}>{product.title}</T>
          <T>{money(Number(product.price) * cart[product.id])} · تعداد {cart[product.id].toLocaleString('fa-IR')}</T>
          <View style={{ flexDirection: 'row-reverse', gap: 8 }}>
            <View style={{ flex: 1 }}><Btn title="افزودن یکی" onPress={() => updateCart(product.id, cart[product.id] + 1)} /></View>
            <View style={{ flex: 1 }}><Btn title="کم کردن یکی" onPress={() => updateCart(product.id, cart[product.id] - 1)} /></View>
          </View>
        </Card>
      ))}
      {!me ? login : (
        <Card>
          <Input placeholder="نام گیرنده" value={customerName || me.full_name || ''} onChangeText={setCustomerName} />
          <Input placeholder="نشانی کامل محل تحویل" multiline value={address} onChangeText={setAddress} />
          <T s={{ fontSize: 12, color: '#68786e' }}>هزینه ارسال در مبلغ نهایی محاسبه می‌شود. در صورت کافی بودن موجودی کیف پول، امکان پرداخت از کیف پول وجود دارد.</T>
          <Btn title={busy ? 'در حال ثبت سفارش…' : ui.texts.checkout} onPress={placeOrder} disabled={busy || !address.trim() || !(customerName.trim() || me.full_name)} />
          {!!message && <T>{message}</T>}
        </Card>
      )}
    </>;
  } else if (!me) {
    body = login;
  } else if (tab === 'orders') {
    body = !orders.length ? <T>هنوز سفارشی ندارید.</T> : orders.map(order => (
      <Card key={order.id}>
        <T s={{ fontWeight: 'bold' }}>{order.order_code}</T>
        <T>{money(order.total)}</T>
        <T>وضعیت: {STATUS[order.status] || order.status}</T>
        <T>پرداخت: {order.payment_status === 'paid' ? 'پرداخت‌شده' : 'در انتظار پرداخت'}</T>
      </Card>
    ));
  } else {
    body = (
      <Card>
        <T s={{ fontSize: 16, fontWeight: 'bold' }}>{me.full_name || me.phone}</T>
        <Btn title="کیف پول، آدرس‌ها و جزئیات حساب" onPress={() => Linking.openURL(`${BASE}/account`)} />
        {!!ui.texts.support && <Btn title="تماس با پشتیبانی" onPress={() => Linking.openURL(`tel:${ui.texts.support}`)} />}
        <Btn title={busy ? 'در حال خروج…' : 'خروج از حساب این دستگاه'} onPress={logout} disabled={busy} />
      </Card>
    );
  }

  const tabs = Object.keys(ui.tabs || {}).filter(key => ui.features?.[key] !== false);
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: ui.bg }}>
      <View style={{ flexDirection: 'row-reverse', alignItems: 'center', gap: 10, padding: 12, backgroundColor: ui.primary }}>
        {!!abs(ui.logo) && <Image source={{ uri: abs(ui.logo) }} style={{ width: 40, height: 40, borderRadius: 10, backgroundColor: '#fff' }} resizeMode="contain" />}
        <T s={{ color: '#fff', fontWeight: 'bold', fontSize: 16 }}>{ui.name}</T>
      </View>
      <ScrollView contentContainerStyle={{ padding: 14 }} keyboardShouldPersistTaps="handled">
        {body}
        {!!message && tab !== 'cart' && <T s={{ color: '#a33', marginTop: 8 }}>{message}</T>}
      </ScrollView>
      <View
        style={{
          flexDirection: 'row-reverse',
          backgroundColor: '#fff',
          borderTopWidth: 1,
          borderTopColor: '#e5ece6',
          paddingHorizontal: 6,
          paddingTop: 7,
          paddingBottom: Platform.OS === 'android' ? 8 : 6,
          shadowColor: '#153b26',
          shadowOffset: { width: 0, height: -3 },
          shadowOpacity: 0.06,
          shadowRadius: 8,
          elevation: 12,
        }}
      >
        {tabs.map(key => {
          const kind = getTabKind(key);
          const selected = tab === key;
          const tint = selected ? (ui.primary || '#075b35') : '#74847a';
          const label = TAB_LABELS[kind] || ui.tabs[key] || String(key);

          return (
            <Pressable
              key={key}
              accessibilityRole="tab"
              accessibilityLabel={label}
              accessibilityState={{ selected }}
              onPress={() => { setTab(key); setMessage(''); }}
              style={({ pressed }) => ({
                flex: 1,
                minWidth: 0,
                alignItems: 'center',
                justifyContent: 'center',
                paddingVertical: 2,
                opacity: pressed ? 0.72 : 1,
              })}
            >
              <View
                style={{
                  width: 58,
                  height: 34,
                  alignItems: 'center',
                  justifyContent: 'center',
                  borderRadius: 18,
                  backgroundColor: selected ? '#eaf4ed' : 'transparent',
                  marginBottom: 3,
                }}
              >
                <SymbolView
                  name={TAB_SYMBOLS[kind]}
                  size={23}
                  tintColor={tint}
                />
                {kind === 'cart' && cartCount > 0 && (
                  <View
                    style={{
                      position: 'absolute',
                      top: -3,
                      right: 2,
                      minWidth: 18,
                      height: 18,
                      paddingHorizontal: 3,
                      borderRadius: 9,
                      backgroundColor: '#d94841',
                      borderWidth: 2,
                      borderColor: '#fff',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <Text style={{ color: '#fff', fontSize: 9, fontWeight: '700', textAlign: 'center' }}>
                      {cartCount > 99 ? 'Û¹Û¹+' : cartCount.toLocaleString('fa-IR')}
                    </Text>
                  </View>
                )}
              </View>
              <T
                numberOfLines={1}
                s={{
                  textAlign: 'center',
                  fontSize: 11,
                  color: selected ? (ui.primary || '#075b35') : '#617266',
                  fontWeight: selected ? 'bold' : 'normal',
                }}
              >
                {label}
              </T>
            </Pressable>
          );
        })}
      </View>
    </SafeAreaView>
  );
}

export default function App() {
  return <SafeAreaProvider><Main /></SafeAreaProvider>;
}
