package com.onesa.pasofi.netum;

import static org.junit.Assert.*;

import org.junit.Test;

public class NetumPermissionsTest {
    @Test public void android12AndLaterUseNearbyDevicePermissions() {
        for (int sdk : new int[]{31, 33, 36}) {
            assertArrayEquals(new String[]{"android.permission.BLUETOOTH_SCAN", "android.permission.BLUETOOTH_CONNECT"},
                NetumPermissions.scan(sdk));
            assertArrayEquals(new String[]{"android.permission.BLUETOOTH_CONNECT"}, NetumPermissions.connect(sdk));
            assertArrayEquals(new String[]{"android.permission.BLUETOOTH_SCAN"}, NetumPermissions.discover(sdk));
        }
    }

    @Test public void android11AndEarlierConnectWithInstallPermissionsAndDiscoverWithLocation() {
        for (int sdk : new int[]{24, 29, 30}) {
            assertArrayEquals(new String[]{"android.permission.ACCESS_FINE_LOCATION"}, NetumPermissions.scan(sdk));
            assertArrayEquals(new String[0], NetumPermissions.connect(sdk));
            assertArrayEquals(new String[]{"android.permission.ACCESS_FINE_LOCATION"}, NetumPermissions.discover(sdk));
        }
    }

    @Test public void onlyClassicRadiosThatCouldBePrintersAreListed() {
        int unknown = 0, classic = 1, lowEnergy = 2, dual = 3;
        assertTrue(NetumPermissions.mayBePrinter(0x0600, classic)); // imaging
        assertTrue(NetumPermissions.mayBePrinter(0x0500, dual)); // peripheral
        assertTrue(NetumPermissions.mayBePrinter(0x1F00, unknown)); // uncategorized
        assertTrue(NetumPermissions.mayBePrinter(0x0000, classic)); // miscellaneous
        assertFalse(NetumPermissions.mayBePrinter(0x0600, lowEnergy));
        for (int major : new int[]{0x0100, 0x0200, 0x0300, 0x0400, 0x0700, 0x0800, 0x0900}) {
            assertFalse(NetumPermissions.mayBePrinter(major, classic));
        }
    }
}
