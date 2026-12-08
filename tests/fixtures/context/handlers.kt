package com.example.api

class PaymentHandler {
    fun processPayment(request: PaymentRequest): PaymentResult {
        return chargeCustomer(request)
    }

    private fun chargeCustomer(request: PaymentRequest): PaymentResult {
        return gateway.charge(request)
    }
}
