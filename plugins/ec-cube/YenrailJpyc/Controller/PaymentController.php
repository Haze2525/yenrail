<?php

namespace Plugin\YenrailJpyc\Controller;

use Eccube\Controller\AbstractController;
use Eccube\Entity\Master\OrderStatus;
use Eccube\Entity\Order;
use Eccube\Repository\OrderRepository;
use Eccube\Service\CartService;
use Eccube\Service\OrderHelper;
use Plugin\YenrailJpyc\Service\Config;
use Plugin\YenrailJpyc\Service\JpycOrders;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\Routing\Annotation\Route;

class PaymentController extends AbstractController
{
    public function __construct(
        private CartService $cartService,
        private OrderRepository $orderRepository,
        private JpycOrders $orders,
        private Config $config,
    ) {
    }

    /** The buyer's own order, from their cart's session: an order id from the browser is never used. */
    private function buyersOrder(): ?Order
    {
        $preOrderId = $this->cartService->getPreOrderId();
        if (!$preOrderId) {
            return null;
        }
        $order = $this->orderRepository->findOneBy(['pre_order_id' => $preOrderId]);

        return $order && $this->orders->isOurs($order) ? $order : null;
    }

    private function complete(Order $order)
    {
        $this->cartService->clear();
        $this->session->set(OrderHelper::SESSION_ORDER_ID, $order->getId());

        return $this->redirectToRoute('shopping_complete');
    }

    /**
     * @Route("/yenrail_jpyc/pay", name="yenrail_jpyc_pay", methods={"GET"})
     */
    public function pay()
    {
        $order = $this->buyersOrder();
        if (!$order) {
            return $this->redirectToRoute('cart');
        }
        if ($order->getOrderStatus()->getId() !== OrderStatus::PENDING) {
            return $this->redirectToRoute('yenrail_jpyc_return');
        }
        try {
            $invoice = $this->orders->invoiceFor($order);
        } catch (\YenrailException $e) {
            log_error('[yenrail] ' . $e->getMessage(), [$order->getId()]);
            $this->addError('JPYCでのお支払いを、いま始められません。少し時間をおいて、このページを開き直してください。');

            return $this->redirectToRoute('shopping_error');
        }
        if (($invoice['status'] ?? '') === 'paid') {
            return $this->redirectToRoute('yenrail_jpyc_return');
        }
        $button = ['endpoint' => rtrim($this->config->get('YENRAIL_ENDPOINT'), '/'), 'invoice' => $invoice['id'], 'locale' => 'ja'];
        if ($this->config->get('YENRAIL_WALLET_URL') !== '') {
            $button['wallet'] = $this->config->get('YENRAIL_WALLET_URL');
        }

        return $this->render('YenrailJpyc/Resource/template/pay.twig', [
            'Order' => $order,
            'invoice' => $invoice,
            'sdk_url' => $this->config->sdkUrl(),
            'button' => $button,
        ]);
    }

    /**
     * After paying the buyer comes here; the order is shown paid only when the checkout server says so.
     *
     * @Route("/yenrail_jpyc/return", name="yenrail_jpyc_return", methods={"GET"})
     */
    public function back()
    {
        $order = $this->buyersOrder();
        if (!$order) {
            return $this->redirectToRoute('cart');
        }
        try {
            $paid = $this->orders->settle($order);
        } catch (\YenrailException $e) {
            $paid = false;
        }
        if ($paid) {
            return $this->complete($order);
        }

        return $this->render('YenrailJpyc/Resource/template/waiting.twig', ['Order' => $order]);
    }

    /**
     * The checkout server's webhook: WEBHOOK_URL=<shop>/yenrail_jpyc/webhook. The signature is checked, then the
     * payment is read back from the server; the body itself decides nothing.
     *
     * @Route("/yenrail_jpyc/webhook", name="yenrail_jpyc_webhook", methods={"POST"})
     */
    public function webhook(Request $request)
    {
        $secret = $this->config->get('YENRAIL_HOOK_SECRET');
        $raw = (string) $request->getContent();
        if ($secret === '' || !\Yenrail::verifyWebhook($raw, (string) $request->headers->get('yenrail-signature', ''), $secret)) {
            return new JsonResponse(['ok' => false, 'error' => 'bad_signature'], 400);
        }
        $event = json_decode($raw, true);
        $data = is_array($event) && isset($event['data']) && is_array($event['data']) ? $event['data'] : [];
        if (($event['type'] ?? '') === 'payment.paid' && isset($data['orderId']) && preg_match('/^eccube-(\d+)$/', (string) $data['orderId'], $m)) {
            $order = $this->orderRepository->find((int) $m[1]);
            if ($order) {
                try {
                    $this->orders->settle($order);
                } catch (\YenrailException $e) {
                    // not read back: an error answer makes the server send the event again later
                    return new JsonResponse(['ok' => false, 'error' => $e->errorCode], 503);
                }
            }
        }

        return new JsonResponse(['ok' => true]);
    }
}
