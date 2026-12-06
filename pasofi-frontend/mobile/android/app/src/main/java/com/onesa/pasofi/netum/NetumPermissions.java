package com.onesa.pasofi.netum;

/** Bluetooth runtime permissions by Android API level. Android 11 and lower grant BLUETOOTH and BLUETOOTH_ADMIN at install. */
final class NetumPermissions {
    static final String SCAN = "android.permission.BLUETOOTH_SCAN";
    static final String CONNECT = "android.permission.BLUETOOTH_CONNECT";
    static final String FINE_LOCATION = "android.permission.ACCESS_FINE_LOCATION";
    static final int ANDROID_12 = 31;

    private NetumPermissions() {}

    /** Needed to list paired printers, read their names and open an RFCOMM connection. */
    static String[] connect(int sdk) {
        return sdk >= ANDROID_12 ? new String[]{CONNECT} : new String[0];
    }

    /** Needed to find unpaired printers. Paired printers stay available without it. */
    static String[] discover(int sdk) {
        return sdk >= ANDROID_12 ? new String[]{SCAN} : new String[]{FINE_LOCATION};
    }

    /** What an operator-started scan asks for. */
    static String[] scan(int sdk) {
        return sdk >= ANDROID_12 ? new String[]{SCAN, CONNECT} : new String[]{FINE_LOCATION};
    }

    /** Excludes radios that are never receipt printers. Printers report Imaging, Peripheral or no class. */
    static boolean mayBePrinter(int majorDeviceClass, int deviceType) {
        boolean classic = deviceType == 0 || deviceType == 1 || deviceType == 3;
        switch (majorDeviceClass) {
            case 0x0100: // computer
            case 0x0200: // phone
            case 0x0300: // networking
            case 0x0400: // audio and video
            case 0x0700: // wearable
            case 0x0800: // toy
            case 0x0900: // health
                return false;
            default:
                return classic;
        }
    }
}
