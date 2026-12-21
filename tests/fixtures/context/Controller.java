package com.example.web;

import com.example.service.OrderService;

@RestController
public class OrderController {

    @GetMapping("/orders/{id}")
    public ResponseEntity<Order> getOrder(@PathVariable String id) {
        return ResponseEntity.ok(orderService.findOrder(id));
    }

    @PostMapping("/orders")
    public Order createOrder(@RequestBody Order order) {
        return orderService.saveOrder(order);
    }

    private void internalHelper() {
        validateOrder();
    }
}
