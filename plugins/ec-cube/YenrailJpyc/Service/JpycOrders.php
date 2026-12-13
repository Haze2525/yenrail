<?php

namespace Plugin\YenrailJpyc\Service;

use Doctrine\ORM\EntityManagerInterface;
use Eccube\Entity\Master\OrderStatus;
use Eccube\Entity\Order;
use Eccube\Service\MailService;
use Eccube\Service\PurchaseFlow\PurchaseContext;
use Eccube\Service\PurchaseFlow\PurchaseFlow;
use Plugin\YenrailJpyc\Service\Method\Jpyc;

/**
 * An order's invoice on the checkout server, and the one way an order becomes paid: settle().
 * The invoice's orderId is "eccube-<order id>", so the order needs no extra column.
 */
class JpycOrders
{
    public function __construct(
        private EntityManagerInterface $entityManager,
        private PurchaseFlow $shoppingPurchaseFlow,
        private MailService $mailService,
        private Config $config,
    ) {
    }

    /** The amount as whole yen ("1200"), or null when it has a fraction (JPYC is paid in whole yen here). */
    public static function yen($total): ?string
    {
        if (!preg_match('/^(\d+)(?:\.0+)?$/', (string) $total, $m)) {
            return null;
        }
        $s = ltrim($m[1], '0');

        return $s === '' ? '0' : $s;
    }

    public static function ref(Order $order): string
    {
        return 'eccube-' . $order->getId();
    }

    public function isOurs(Order $order): bool
    {
        return $order->getPayment() && $order->getPayment()->getMethodClass() === Jpyc::class;
    }

    /** The order's invoice that can still be paid (or is paid). A retry returns the same one: the key is the order's. */
    public function invoiceFor(Order $order): array
    {
        $amount = self::yen($order->getPaymentTotal());
        if ($amount === null || $amount === '0') {
            throw new \YenrailException('The order total must be a whole number of yen', 'bad_amount', 0);
        }
        $client = $this->config->client();
        for ($try = 1; $try <= 5; ++$try) {
            $inv = $client->createInvoice([
                'amount' => $amount,
                'orderId' => self::ref($order),
                'memo' => 'ご注文 ' . $order->getOrderNo(),
                'expiresInMinutes' => 60,
            ], self::ref($order) . '-' . $order->getPreOrderId() . '-' . $amount . '-' . $try);
            if (in_array($inv['status'] ?? '', ['open', 'reserved', 'paid'], true)) {
                return $inv;
            }
        }
        throw new \YenrailException('No open invoice for the order', 'no_invoice', 0);
    }

    /** A payment the checkout server holds as paid for this order, in full. Read from the server, never from a request. */
    public function paidPayment(Order $order): ?array
    {
        $amount = self::yen($order->getPaymentTotal());
        $list = $this->config->client()->payments(['orderId' => self::ref($order), 'status' => 'paid', 'limit' => 20]);
        foreach ($list['data'] ?? [] as $p) {
            if (($p['status'] ?? '') === 'paid' && ($p['orderId'] ?? '') === self::ref($order) && ($p['amount'] ?? '') === $amount) {
                return $p;
            }
        }

        return null;
    }

    /**
     * Moves a pending JPYC order to 新規受付 when its invoice is paid in full, once, whoever asks first (the webhook or
     * the buyer's return): the move is a single UPDATE from pending, so only one request commits the order and mails it.
     * True when the order is paid.
     */
    public function settle(Order $order): bool
    {
        if (!$this->isOurs($order)) {
            return false;
        }
        $status = $order->getOrderStatus() ? $order->getOrderStatus()->getId() : null;
        if ($status !== OrderStatus::PENDING) {
            return $status === OrderStatus::NEW && $order->getPaymentDate() !== null;
        }
        $p = $this->paidPayment($order);
        if (!$p) {
            return false;
        }
        $claimed = $this->entityManager->createQuery('UPDATE Eccube\Entity\Order o SET o.OrderStatus = :to WHERE o.id = :id AND o.OrderStatus = :from')
            ->setParameters(['to' => OrderStatus::NEW, 'from' => OrderStatus::PENDING, 'id' => $order->getId()])
            ->execute();
        $this->entityManager->refresh($order);
        if ($claimed !== 1) {
            return $order->getPaymentDate() !== null;
        }
        $order->setPaymentDate(new \DateTime());
        $order->setNote(trim(($order->getNote() ?? '') . "\nJPYC " . $p['id'] . ' ' . ($p['payer'] ?? '') . ' ' . ($p['txHash'] ?? '')));
        $this->shoppingPurchaseFlow->commit($order, new PurchaseContext());
        $this->entityManager->flush();
        $this->mailService->sendOrderMail($order);

        return true;
    }
}
