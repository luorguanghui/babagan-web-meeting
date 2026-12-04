import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';

import { useAccount } from '../account/account-context.js';
import { useClientHost } from '../client/client-host.js';
import { PersonalDeviceDirectory, type PersonalDeviceSnapshot } from './personal-device-directory.js';

const DeviceContext = createContext<PersonalDeviceDirectory | undefined>(undefined);
const empty: PersonalDeviceSnapshot = { devices: [], nativeSupported: false, online: false, connecting: false, enrolling: false };
const emptySnapshot = () => empty;
const emptySubscribe = () => () => {};

export function PersonalDevicesProvider({ children }: { children: ReactNode }) {
  const { state: { account }, invalidate } = useAccount();
  const { host, info } = useClientHost();
  const platform = host?.platform ?? 'browser';
  const nativeHost = host?.platform === 'windows' && info?.personalDevices ? host : undefined;
  const transportHost = info?.personalP2pTransport === 1 ? host : undefined;
  const label = info?.deviceName;
  const [current, setCurrent] = useState<{ accountId: string; directory: PersonalDeviceDirectory }>();
  useEffect(() => {
    if (!account) { setCurrent(undefined); return; }
    const directory = new PersonalDeviceDirectory(account, platform, { label, nativeHost, transportHost, expired: () => invalidate(account) });
    setCurrent({ accountId: account.id, directory });
    directory.start();
    return () => directory.close();
  }, [account, platform, label, nativeHost, transportHost, invalidate]);
  return <DeviceContext.Provider value={current?.accountId === account?.id ? current?.directory : undefined}>{children}</DeviceContext.Provider>;
}

export function usePersonalDevices() {
  const directory = useContext(DeviceContext);
  const snapshot = useSyncExternalStore(directory?.subscribe ?? emptySubscribe,
    directory?.getSnapshot ?? emptySnapshot, emptySnapshot);
  return { directory, snapshot };
}
