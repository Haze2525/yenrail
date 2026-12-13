class CreateOrders < ActiveRecord::Migration[8.0]
  def change
    create_table :orders do |t|
      t.string :token, null: false, index: { unique: true }
      t.integer :amount, null: false
      t.string :status, null: false, default: "pending"
      t.string :invoice_id
      t.string :payment_id
      t.timestamps
    end
  end
end
