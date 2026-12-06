package com.onesa.pasofi.netum;

/** A rejected printer action. The message is safe to show to the operator. */
public final class NetumPrinterException extends Exception {
    public enum Code { UNAVAILABLE, BLUETOOTH_OFF, PERMISSION, CONSENT, BUSY, DEVICE, NOT_CONNECTED, RECEIPT }

    public final Code code;

    NetumPrinterException(Code code, String message) {
        super(message);
        this.code = code;
    }
}
